// AI CS/Sales bot on top of GOWA. Zero npm dependencies: node:http + fetch + node:sqlite (Node 24).
// GOWA owns the WhatsApp side (multi-device, QR login, sessions); this file only answers chats.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const env = process.env;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CFG = {
  port: +env.PORT || 8080,
  gowa: env.GOWA_URL || 'http://localhost:3000',
  gowaAuth: env.GOWA_BASIC_AUTH || '',
  secret: env.WEBHOOK_SECRET || '',
  aiBase: (env.AI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, ''),
  aiKey: env.AI_API_KEY || '',
  aiModel: env.AI_MODEL || 'gpt-4o-mini',
  aiTimeout: +env.AI_TIMEOUT_MS || 30000,
  historyTurns: +env.HISTORY_TURNS || 12,
  pauseMinutes: +env.HUMAN_PAUSE_MINUTES || 60,
  dataDir: env.DATA_DIR || path.join(HERE, 'data'),
  accountsFile: env.ACCOUNTS_FILE || path.join(HERE, 'accounts.json'),
};

// ---------- pure logic (tested in server.test.js) ----------

export function validSignature(raw, header, secret) {
  const want = Buffer.from('sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex'));
  const got = Buffer.from(String(header || ''));
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

/** GOWA webhook event -> normalized 1:1 message, or null for anything the bot should ignore. */
export function parseIncoming(evt) {
  if (evt?.event !== 'message' || !evt.payload || !evt.device_id) return null;
  const p = evt.payload;
  const chat = p.chat_id || p.from;
  if (!chat || !p.id || /@(g\.us|newsletter|broadcast)$/.test(chat)) return null; // groups, channels, status
  return {
    device: evt.device_id,
    chat,
    id: p.id,
    text: String(p.body || '').trim(),
    fromMe: !!p.is_from_me,
    viaApi: evt.source === 'api' || p.source === 'api',
    name: p.sender_display_name || p.from_name || '',
  };
}

const ORDER_RE = /\[ORDER\]([\s\S]*?)(?:\[\/ORDER\]|$)/i;

/** Strip control markers from the AI reply. A completed order always hands the chat to a human. */
export function parseReply(reply) {
  const order = reply.match(ORDER_RE)?.[1].replace(/\[HANDOFF\]/gi, '').trim() || null;
  const text = reply.replace(ORDER_RE, '').replace(/\[HANDOFF\]/gi, '').trim();
  return { handoff: /\[HANDOFF\]/i.test(reply) || !!order, order, text };
}

export function systemPrompt(acc, knowledge) {
  return `${acc.persona || 'Kamu adalah CS toko yang ramah.'}

Aturan:
- Jawab singkat (maks 3-4 kalimat), ramah, pakai bahasa yang sama dengan pelanggan.
- Hanya pakai fakta dari PENGETAHUAN. Jangan mengarang harga, stok, ongkir, atau kebijakan; kalau tidak ada, bilang akan dicek admin.
- Kalau pelanggan mau pesan, kumpulkan: nama, alamat lengkap, produk + varian/ukuran, jumlah. Tanyakan yang belum ada, jangan semua sekaligus kalau sebagian sudah disebut.
  Setelah lengkap, tulis ringkasan pesanan ke pelanggan, bilang admin akan kirim total + ongkir, lalu di paling akhir tambahkan:
  [ORDER]Nama: ...; Alamat: ...; Pesanan: ...; Catatan: ...[/ORDER]
- Tambahkan [HANDOFF] di akhir jawaban jika: pelanggan minta bicara dengan manusia/admin, komplain serius, kirim bukti transfer/konfirmasi pembayaran, atau kamu tidak bisa menjawab.

PENGETAHUAN:
${knowledge || '(kosong)'}`;
}

export function toJid(phone) {
  return phone.includes('@') ? phone : phone.replace(/\D/g, '') + '@s.whatsapp.net';
}

// ---------- storage ----------

export function openStore(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS msg (device TEXT, chat TEXT, role TEXT, content TEXT, ts INTEGER DEFAULT (unixepoch()));
    CREATE INDEX IF NOT EXISTS msg_chat ON msg (device, chat);
    CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, ts INTEGER DEFAULT (unixepoch()));
    CREATE TABLE IF NOT EXISTS pause (device TEXT, chat TEXT, until INTEGER, PRIMARY KEY (device, chat));
    CREATE TABLE IF NOT EXISTS orders (device TEXT, chat TEXT, name TEXT, summary TEXT, ts INTEGER DEFAULT (unixepoch()));
    CREATE TABLE IF NOT EXISTS usage (device TEXT, day TEXT, model TEXT, prompt INTEGER, completion INTEGER,
                                      PRIMARY KEY (device, day, model));
  `);
  const q = {
    seen: db.prepare('INSERT OR IGNORE INTO seen (id) VALUES (?)'),
    save: db.prepare('INSERT INTO msg (device, chat, role, content) VALUES (?, ?, ?, ?)'),
    hist: db.prepare('SELECT role, content FROM msg WHERE device = ? AND chat = ? ORDER BY rowid DESC LIMIT ?'),
    pause: db.prepare('INSERT OR REPLACE INTO pause VALUES (?, ?, ?)'),
    paused: db.prepare('SELECT until FROM pause WHERE device = ? AND chat = ?'),
    order: db.prepare('INSERT INTO orders (device, chat, name, summary) VALUES (?, ?, ?, ?)'),
    usage: db.prepare(`INSERT INTO usage VALUES (?, date('now', '+7 hours'), ?, ?, ?)
                       ON CONFLICT DO UPDATE SET prompt = prompt + excluded.prompt, completion = completion + excluded.completion`),
  };
  return {
    /** true the first time an id is seen; GOWA retries webhooks up to 5x. */
    firstSeen: (id) => q.seen.run(id).changes === 1,
    save: (d, c, role, content) => q.save.run(d, c, role, content),
    history: (d, c, n) => q.hist.all(d, c, n).reverse(),
    pause: (d, c, minutes) => q.pause.run(d, c, Math.floor(Date.now() / 1000) + minutes * 60),
    isPaused: (d, c) => (q.paused.get(d, c)?.until ?? 0) > Date.now() / 1000,
    saveOrder: (d, c, name, summary) => q.order.run(d, c, name, summary),
    addUsage: (d, model, u) => q.usage.run(d, model, u?.prompt_tokens || 0, u?.completion_tokens || 0),
    usage: () => db.prepare('SELECT * FROM usage ORDER BY day DESC, device').all(),
    prune: () => db.exec(`DELETE FROM seen WHERE ts < unixepoch() - 86400;
                          DELETE FROM msg WHERE ts < unixepoch() - 90 * 86400;`),
  };
}

// ---------- side effects ----------

// ponytail: accounts.json + knowledge are re-read per message, so edits apply without restart.
// Fine for a few msgs/sec; cache by mtime if that ever shows up in a profile.
function account(device) {
  const all = JSON.parse(fs.readFileSync(CFG.accountsFile, 'utf8'));
  const acc = all[device] || all.default;
  if (!acc) return null;
  const kFile = acc.knowledge && path.resolve(path.dirname(CFG.accountsFile), acc.knowledge);
  return { acc, knowledge: kFile && fs.existsSync(kFile) ? fs.readFileSync(kFile, 'utf8') : '' };
}

async function gowa(device, route, body) {
  const headers = { 'Content-Type': 'application/json', 'X-Device-Id': device };
  if (CFG.gowaAuth) headers.Authorization = 'Basic ' + Buffer.from(CFG.gowaAuth).toString('base64');
  const res = await fetch(CFG.gowa + route, {
    method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`GOWA ${route} ${res.status}: ${await res.text().catch(() => '')}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 429 / 5xx / network errors are worth one retry; other 4xx are config bugs. */
export const isTransient = (status) => status === 0 || status === 429 || status >= 500;

// Primary provider, plus an optional fallback (another model and/or another provider) used when it fails.
const PROVIDERS = [
  { base: CFG.aiBase, key: CFG.aiKey, model: CFG.aiModel },
  env.AI_FALLBACK_MODEL && {
    base: (env.AI_FALLBACK_BASE_URL || CFG.aiBase).replace(/\/$/, ''),
    key: env.AI_FALLBACK_API_KEY || CFG.aiKey,
    model: env.AI_FALLBACK_MODEL,
  },
].filter(Boolean);

async function callProvider(p, messages, attempt = 1) {
  let res;
  try {
    res = await fetch(`${p.base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(p.key && { Authorization: `Bearer ${p.key}` }) },
      body: JSON.stringify({ model: p.model, messages, temperature: 0.4 }),
      signal: AbortSignal.timeout(CFG.aiTimeout),
    });
  } catch (e) {
    res = { ok: false, status: 0, text: async () => e.message };
  }
  if (res.ok) {
    const body = await res.json();
    return { text: body.choices?.[0]?.message?.content?.trim() || '', usage: body.usage, model: p.model };
  }
  if (attempt === 1 && isTransient(res.status)) {
    await sleep(2000);
    return callProvider(p, messages, 2);
  }
  throw new Error(`AI ${p.model} ${res.status}: ${await res.text().catch(() => '')}`);
}

async function ai(messages) {
  const errors = [];
  for (const p of PROVIDERS) {
    try {
      return await callProvider(p, messages);
    } catch (e) {
      errors.push(e.message);
    }
  }
  throw new Error(errors.join(' | '));
}

async function handle(store, m) {
  const found = account(m.device);
  if (!found) return;
  const { acc, knowledge } = found;

  // Message typed by a human on the phone / WA Web: they're taking over this chat.
  if (m.fromMe) {
    if (!m.viaApi) store.pause(m.device, m.chat, CFG.pauseMinutes);
    if (m.text) store.save(m.device, m.chat, 'assistant', m.text);
    return;
  }
  if (!m.text) return; // ponytail: media/stickers/voice ignored; a human sees them on the phone.
  store.save(m.device, m.chat, 'user', m.text);
  if (store.isPaused(m.device, m.chat)) return;

  gowa(m.device, `/message/${encodeURIComponent(m.id)}/read`, { phone: m.chat }).catch(() => {});
  gowa(m.device, '/send/chat-presence', { phone: m.chat, action: 'start' }).catch(() => {});

  const who = `${m.name || ''} ${m.chat.split('@')[0]}`.trim();
  const handOver = (title, detail = `Pesan: "${m.text}"`) => {
    store.pause(m.device, m.chat, CFG.pauseMinutes);
    if (!acc.notify) return;
    return gowa(m.device, '/send/message', {
      phone: toJid(acc.notify),
      message: `${title} (${acc.name || m.device})\nPelanggan: ${who}\n${detail}`,
    }).catch((e) => console.error('notify failed:', e.message));
  };

  const history = store.history(m.device, m.chat, CFG.historyTurns);
  let result;
  try {
    result = await ai([{ role: 'system', content: systemPrompt(acc, knowledge) }, ...history]);
  } catch (e) {
    console.error(`[${m.device}:${m.chat}]`, e.message);
    // Customer gets silence from the bot, but a human is told to pick the chat up.
    return handOver('🔔 AI gagal, mohon dibalas manual');
  }
  store.addUsage(m.device, result.model, result.usage);
  const { handoff, order, text } = parseReply(result.text);

  if (text) {
    await sleep(Math.min(4000, 800 + text.length * 25)); // human-ish typing delay, lowers ban risk
    await gowa(m.device, '/send/message', { phone: m.chat, message: text });
    store.save(m.device, m.chat, 'assistant', text);
  }
  if (order) {
    store.saveOrder(m.device, m.chat, m.name, order);
    await handOver('🛒 Pesanan baru, kirim total + ongkir', order.replace(/;\s*/g, '\n'));
  } else if (handoff) {
    await handOver('🔔 Perlu admin');
  }
}

// One in-flight reply per chat, so bursts ("halo" "kak" "ready?") are answered in order.
const queues = new Map();
function enqueue(key, fn) {
  const next = (queues.get(key) || Promise.resolve())
    .then(fn)
    .catch((e) => console.error(`[${key}]`, e.message))
    .finally(() => queues.get(key) === next && queues.delete(key));
  queues.set(key, next);
}

function start() {
  if (!CFG.secret) throw new Error('WEBHOOK_SECRET wajib diisi (samakan dengan WHATSAPP_WEBHOOK_SECRET di GOWA)');
  fs.mkdirSync(CFG.dataDir, { recursive: true });
  const store = openStore(path.join(CFG.dataDir, 'bot.db'));
  setInterval(() => store.prune(), 3600_000).unref();

  http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') return res.end('ok');
    if (req.method !== 'POST' || req.url !== '/webhook') return res.writeHead(404).end();
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { if ((size += c.length) > 1_000_000) req.destroy(); else chunks.push(c); });
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      if (!validSignature(raw, req.headers['x-hub-signature-256'], CFG.secret)) return res.writeHead(401).end();
      res.end('ok'); // ack fast; AI can take longer than GOWA's 10s webhook timeout
      let m;
      try { m = parseIncoming(JSON.parse(raw)); } catch { return; }
      if (m && store.firstSeen(`${m.device}:${m.id}`)) enqueue(`${m.device}:${m.chat}`, () => handle(store, m));
    });
  }).listen(CFG.port, () => console.log(`bot listening on :${CFG.port}`));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) start();

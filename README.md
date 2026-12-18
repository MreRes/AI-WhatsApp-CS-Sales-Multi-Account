# AI WhatsApp CS & Sales — Multi Account (versi ringan)

Dua container: **GOWA** (gateway WhatsApp, Go) + **bot** (satu file Node, tanpa npm install).

```
WhatsApp ⇄ GOWA (multi-device, QR, sesi, SQLite) ──webhook HMAC──▶ bot/server.js ──▶ AI (OpenAI-compatible)
                         ◀──────────── POST /send/message ─────────────┘
```

## Fitur
- Banyak nomor WA dalam satu GOWA; tiap nomor (device) punya persona + knowledge sendiri.
- Auto-reply AI dengan riwayat percakapan per chat.
- **Human takeover**: admin membalas dari HP → bot diam di chat itu selama `HUMAN_PAUSE_MINUTES`.
- **Handoff**: AI menandai `[HANDOFF]` (minta admin, komplain, mau bayar) → bot diam + kirim notifikasi ke nomor admin.
- **Pencatatan pesanan**: bot menanyakan nama, alamat, produk/varian, dan jumlah sampai lengkap, lalu menyimpannya ke tabel `orders` dan mengirim ringkasan ke admin (`notify`). Chat dijeda supaya admin mengirim total + ongkir.
- **AI cadangan**: `AI_FALLBACK_MODEL` dipakai kalau AI utama gagal. Kalau keduanya gagal, chat dijeda dan admin dikabari.
- **Pemakaian token** dicatat per akun, per hari, per model.
- Abaikan grup, status, dan channel. Dedup retry webhook. Antrean per chat. Jeda mengetik agar tidak terlihat seperti bot.
- Edit `bot/accounts.json` dan `bot/knowledge/*.md` langsung berlaku tanpa restart.

## Jalankan
```bash
cp .env.example .env              # isi GOWA_BASIC_AUTH, WEBHOOK_SECRET, AI_API_KEY
docker compose up -d
```
1. Buka http://localhost:3000 (login dengan `GOWA_BASIC_AUTH`), tambah device, misalnya `toko-a`, lalu scan QR.
2. Tambahkan key `toko-a` di `bot/accounts.json`. Device tanpa entri memakai `default`.
   `notify` = nomor admin yang menerima notifikasi handoff (format `62812...`), boleh kosong.

Tes: `node --test bot/server.test.js`

## Operasional
- **Backup** sesi WA dan riwayat chat bot. Kalau sesi WA hilang, semua nomor harus scan QR ulang:
  ```bash
  docker compose stop
  docker run --rm -v ai-whatsapp-cs-sales-multi-account-main_gowa_data:/a -v ai-whatsapp-cs-sales-multi-account-main_bot_data:/b -v "$PWD":/out alpine tar czf /out/backup.tgz /a /b
  docker compose start
  ```
- **Upgrade GOWA**: `docker pull aldinokemal2104/go-whatsapp-web-multidevice:latest`, tes, lalu ganti digest di `docker-compose.yml`.
- **Buka jeda semua chat**:
  `echo 'new (require("node:sqlite").DatabaseSync)("/data/bot.db").exec("DELETE FROM pause")' | docker compose exec -T bot node -`
- **Lihat pesanan / pemakaian token**:
  `echo 'const db=new (require("node:sqlite").DatabaseSync)("/data/bot.db");console.table(db.prepare("SELECT * FROM orders ORDER BY ts DESC LIMIT 20").all());console.table(db.prepare("SELECT * FROM usage ORDER BY day DESC LIMIT 30").all())' | docker compose exec -T bot node -`
- Log Docker dibatasi 3×10 MB per container.

## Audit stack lama → stack ini

| | Lama (NestJS) | Sekarang |
|---|---|---|
| Container | postgres+pgvector, redis, api, web (Next.js), nginx, prometheus | gowa, bot |
| Batas RAM | ±2,3 GB (512M+256M+1G+512M) | 384 MB (256M+128M) |
| Kode | ±45.000 baris TS, 24 modul, ±40 dependensi | ±200 baris JS, 0 dependensi |
| Sesi WA | Baileys in-process (crash API = WA putus) | GOWA terpisah, pakai SQLite |
| Antrean | Redis + BullMQ | Promise per chat |
| Knowledge | pgvector + embedding | file Markdown dimasukkan ke prompt |
| Panel admin | Next.js custom | dashboard GOWA (QR/device) + HP admin untuk chat |

**Sengaja tidak dibawa** (tambahkan kalau benar-benar dibutuhkan):
- Broadcast/campaign: berisiko ban nomor.
- Dashboard inbox, multi-user/role, analitik closing, SLA, CSAT: admin membalas langsung dari HP/WA Web.
- RAG/vector search: kalau knowledge sudah lebih dari ±30 halaman, baru potong per topik.
- Pesan media/suara: diabaikan bot; admin melihatnya di HP.
- Sinkron stok produk dari DB/Sheets: perbarui file knowledge.

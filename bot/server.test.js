// Run: node --test bot/server.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { validSignature, parseIncoming, parseReply, toJid, openStore, isTransient } from './server.js';

test('retry only transient AI errors', () => {
  assert.deepEqual([0, 429, 500, 503, 400, 401].map(isTransient), [true, true, true, true, false, false]);
});

test('webhook signature', () => {
  const raw = Buffer.from('{"a":1}');
  const sig = 'sha256=' + crypto.createHmac('sha256', 's3cret').update(raw).digest('hex');
  assert.ok(validSignature(raw, sig, 's3cret'));
  assert.ok(!validSignature(raw, sig, 'other'));
  assert.ok(!validSignature(raw, undefined, 's3cret'));
});

test('parse incoming', () => {
  const evt = { event: 'message', device_id: 'toko-a', payload: { id: 'M1', chat_id: '6281@s.whatsapp.net', body: ' halo ', is_from_me: false, from_name: 'Budi' } };
  assert.deepEqual(parseIncoming(evt), { device: 'toko-a', chat: '6281@s.whatsapp.net', id: 'M1', text: 'halo', fromMe: false, viaApi: false, name: 'Budi' });
  assert.equal(parseIncoming({ ...evt, payload: { ...evt.payload, chat_id: '123@g.us' } }), null);
  assert.equal(parseIncoming({ ...evt, event: 'message.ack' }), null);
});

test('reply markers', () => {
  assert.deepEqual(parseReply('Saya sambungkan ke admin ya [HANDOFF]'), { handoff: true, order: null, text: 'Saya sambungkan ke admin ya' });
  assert.deepEqual(parseReply('Ready kak'), { handoff: false, order: null, text: 'Ready kak' });
  assert.deepEqual(parseReply('Siap kak, admin kirim total ya.\n[ORDER]Nama: Budi; Pesanan: Hoodie L x1[/ORDER]'),
    { handoff: true, order: 'Nama: Budi; Pesanan: Hoodie L x1', text: 'Siap kak, admin kirim total ya.' });
  // model forgot the closing tag and added HANDOFF too
  assert.deepEqual(parseReply('Oke kak [ORDER]Nama: Budi [HANDOFF]'), { handoff: true, order: 'Nama: Budi', text: 'Oke kak' });
  assert.equal(toJid('0812-34'), '081234@s.whatsapp.net');
});

test('store: dedup, history order, pause', () => {
  const s = openStore(':memory:');
  assert.ok(s.firstSeen('d:1'));
  assert.ok(!s.firstSeen('d:1'));
  s.save('d', 'c', 'user', 'a');
  s.save('d', 'c', 'assistant', 'b');
  s.save('d', 'c', 'user', 'c');
  assert.deepEqual(s.history('d', 'c', 2).map((r) => r.content), ['b', 'c']);
  assert.ok(!s.isPaused('d', 'c'));
  s.pause('d', 'c', 5);
  assert.ok(s.isPaused('d', 'c'));
  assert.ok(!s.isPaused('d', 'other'));
  s.addUsage('d', 'm', { prompt_tokens: 10, completion_tokens: 2 });
  s.addUsage('d', 'm', { prompt_tokens: 5, completion_tokens: 1 });
  s.addUsage('d', 'm', undefined);
  const [u] = s.usage();
  assert.deepEqual([u.device, u.model, u.prompt, u.completion], ['d', 'm', 15, 3]);
});

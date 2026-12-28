'use strict';
// Aparatos retirados o caducados, y turnos de otros en el móvil de un invitado.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { start } = require('./helpers/server');
const { WebSocketServer, WebSocket } = require(path.join(__dirname, '..', 'remote', 'node_modules', 'ws'));
const { createGatewayClient } = require('../remote/src/gateway/client');
const createTalk = require('../remote/src/features/talk');
const discover = require('../remote/src/gateway/discover');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const sha = x => crypto.createHash('sha256').update(x).digest('hex');

function rawWs(port, tok) {
  return new Promise((ok, ko) => {
    const sock = net.connect(port, '127.0.0.1');
    const key = crypto.randomBytes(16).toString('base64');
    let buf = Buffer.alloc(0), up = false;
    const frames = [];
    const api = {
      frames,
      send(text) {
        const p = Buffer.from(text), mask = crypto.randomBytes(4);
        const h = Buffer.from([0x81, 0x80 | p.length]);          // texto, FIN, con máscara (< 126 bytes)
        const m = Buffer.alloc(p.length); for (let i = 0; i < p.length; i++) m[i] = p[i] ^ mask[i % 4];
        sock.write(Buffer.concat([h, mask, m]));
      },
      closeFrame: () => frames.find(f => f.op === 8),
      destroy: () => sock.destroy(),
    };
    function parse() {
      while (buf.length >= 2) {
        const op = buf[0] & 0x0f; let len = buf[1] & 0x7f, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf.length < off + len) return;
        frames.push({ op, data: Buffer.from(buf.subarray(off, off + len)) });
        buf = buf.subarray(off + len);
      }
    }
    sock.on('connect', () => sock.write(`GET /ws?t=${tok} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`));
    sock.on('error', () => {});
    sock.on('data', d => {
      buf = Buffer.concat([buf, d]);
      if (!up) {
        const i = buf.indexOf('\r\n\r\n'); if (i < 0) return;
        const head = buf.subarray(0, i).toString(); buf = buf.subarray(i + 4);
        if (!/^HTTP\/1\.1 101/.test(head)) return ko(new Error('sin upgrade: ' + head.split('\r\n')[0]));
        up = true; ok(api);
      }
      parse();
    });
  });
}
const waitFor = async (fn, ms = 4000) => { for (let t = 0; t < ms; t += 50) { if (fn()) return true; await sleep(50); } return false; };

test('un aparato retirado debe no mover el puntero real aunque no conteste al cierre (control incluido)', async () => {
  const tok = crypto.randomBytes(16).toString('hex');
  const now = Date.now();
  const s = await start({
    env: { TV_DEBUG: '1' },
    files: { 'devices.json': [{ id: 'cafe0001', name: 'Intruso', role: 'guest', h: sha(tok), created: now, seen: now, expires: now + 3600e3 }] },
  });
  try {
    const g = await rawWs(s.port, tok);
    assert.ok(await waitFor(() => g.frames.some(f => f.op === 1)), 'el invitado recibe el saludo');
    // control: con el aparato activo, su línea llega al helper (y así se ve en el registro con TV_DEBUG)
    g.send('m 3 3');
    assert.ok(await waitFor(() => s.logs().includes('ptr m 3 3')), 'control: la línea del invitado activo llega al puntero');
    // el admin (token maestro) retira el aparato
    const a = await s.ws(s.token);
    const r = await a.rpc({ t: 'revoke', dev: 'cafe0001' });
    a.close();
    assert.equal(r.ok, 1);
    assert.ok(await waitFor(() => !!g.closeFrame()), 'llega el marco de cierre');
    const code = g.closeFrame().data.readUInt16BE(0);
    console.log('OBSERVADO cierre', code);
    assert.equal(code, 4001);
    // el cliente no contesta al cierre y sigue mandando líneas del puntero
    g.send('m 9 9');
    g.send('c 1');
    await sleep(800);
    const after = s.logs().split('\n').filter(l => /ptr (m 9 9|c 1)/.test(l));
    console.log('OBSERVADO líneas del puntero tras retirar:', JSON.stringify(after));
    g.destroy();
    assert.deepEqual(after, [], 'tras retirar el aparato, su puntero no debe llegar al helper X');
  } finally { await s.stop(); }
});

/** Gateway falso (protocolo 5): ready; al recibir `send`, manda antes el turno ajeno (si lo hay) y luego el propio. */
async function fakeGw(foreign) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', path: '/ws/stream' });
  await new Promise(r => wss.once('listening', r));
  wss.on('connection', ws => {
    let hand = false;
    ws.on('message', d => {
      const m = JSON.parse(d.toString());
      if (!hand) { hand = true; return ws.send(JSON.stringify({ type: 'ready', session_id: 's', conversation: { id: 'conv-casa' } })); }
      if (m.type !== 'send') return;
      const out = o => ws.send(JSON.stringify(o));
      if (foreign) {
        out({ type: 'turn_start', turn_id: 't-1', turn_seq: 1, ...foreign.start });
        out({ type: 'token', turn_id: 't-1', text: foreign.text });
        out({ type: 'turn_end', turn_id: 't-1', reason: 'done' });
      }
      out({ type: 'turn_start', turn_id: 't-2', turn_seq: 2, conversation: 'conv-casa', origin: 'user', by: { device_id: 'tv', name: 'Salón', self: true } });
      out({ type: 'token', turn_id: 't-2', text: 'Son las diez.' });
      out({ type: 'turn_end', turn_id: 't-2', reason: 'done' });
    });
  });
  return { url: `ws://127.0.0.1:${wss.address().port}/ws/stream`, stop: () => { for (const c of wss.clients) c.terminate(); return new Promise(r => wss.close(r)); } };
}
async function guestAsks(foreign) {
  const g = await fakeGw(foreign);
  const log = { info() {}, warn() {} };
  const client = createGatewayClient({ url: g.url, key: 'clave-falsa-de-prueba', agent: 'main', log });
  const talk = createTalk({ gw: client, cfg: { NAME: 'Salón', OWNER: 'Alfonso' }, media: () => 0, log, audioTailMs: 20 });
  const msgs = [];
  const phone = { devId: 'beef0002', readyState: WebSocket.OPEN, send: s => { if (!Buffer.isBuffer(s)) msgs.push(JSON.parse(s)); } };
  const r = await Promise.race([talk.ask('¿qué hora es?', phone, 'guest', 'Ana', 'phone'), sleep(4000).then(() => ({ timeout: 1 }))]);
  client.close(); await g.stop();
  return { r, msgs };
}
test('control: sin turnos ajenos, el invitado recibe su propia respuesta', async () => {
  const { r, msgs } = await guestAsks(null);
  assert.deepEqual(r, { ok: 1, reply: 'Son las diez.' });
  assert.ok(msgs.some(m => m.ev === 'done' && m.reply === 'Son las diez.'));
});
test('el móvil de un invitado debe no recibir el texto de un aviso (push) que empieza tras su pregunta', async () => {
  const secret = 'Sito: cita en la clínica a las 17:00.';
  const { r, msgs } = await guestAsks({ start: { conversation: 'conv-privada-sito', origin: 'push', by: null }, text: secret });
  console.log('OBSERVADO push → invitado:', JSON.stringify(r));
  assert.ok(!JSON.stringify(msgs).includes(secret) && !JSON.stringify(r).includes(secret), 'el aviso ajeno no debe llegar al móvil del invitado');
});
test('el móvil de un invitado debe no recibir el turno de otro aparato de la casa que empieza tras su pregunta', async () => {
  const secret = 'El código de la alarma es 4321.';
  const { r, msgs } = await guestAsks({ start: { conversation: 'conv-casa', origin: 'user', by: { device_id: 'movil-sito', name: 'Sito', self: false } }, text: secret });
  console.log('OBSERVADO otro aparato → invitado:', JSON.stringify(r));
  assert.ok(!JSON.stringify(msgs).includes(secret) && !JSON.stringify(r).includes(secret), 'el turno de otro aparato no debe llegar al móvil del invitado');
});

function fakeFetch(httpsOk) {
  const calls = [];
  const f = async url => {
    calls.push(url);
    if (url.startsWith('https:') && !httpsOk) throw new Error('ECONNREFUSED');
    return { ok: true, json: async () => ({ service: 'fogar-gateway', name: 'green-house', version: '5.32.1' }) };
  };
  return { f, calls };
}
test('control: elegir gateway por nombre con https respondiendo usa wss', async () => {
  const { f } = fakeFetch(true);
  const g = await discover.probe('green-house', { fetchImpl: f });
  assert.ok(g && g.ws.startsWith('wss://'), JSON.stringify(g));
});
test('elegir gateway por nombre debe no caer a http/ws en claro hacia otro equipo si https no responde', async () => {
  const { f, calls } = fakeFetch(false);
  const g = await discover.probe('green-house', { fetchImpl: f });
  console.log('OBSERVADO intentos:', calls.length, 'último:', calls[calls.length - 1], '→', g && g.ws);
  assert.ok(!g || !g.ws.startsWith('ws://'), 'no debe devolver un gateway por ws:// en claro: ' + (g && g.ws));
});

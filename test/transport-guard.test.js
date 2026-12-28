'use strict';
// Transporte: destinos que no se pueden analizar y procesos hijos de una orden.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { start } = require('./helpers/server');

const sleep = ms => new Promise(r => setTimeout(r, ms));
after(() => { setTimeout(() => process.exit(), 1000); });
async function safeStop(s) { await Promise.race([s.stop(), sleep(3000)]); try { fs.rmSync(s.home, { recursive: true, force: true }); } catch {} }
function raw(port, text) {
  return new Promise(res => {
    let out = ''; const c = net.connect(port, '127.0.0.1', () => c.write(text));
    c.on('data', d => { out += d.toString(); }); c.on('error', () => res(out)); c.on('close', () => res(out));
    setTimeout(() => { c.destroy(); res(out); }, 1500);
  });
}
async function alive(s) { try { return (await s.get('/index.html', { signal: AbortSignal.timeout(2000) })).status === 200; } catch { return false; } }
const tail = s => s.logs().split('\n').filter(l => /Error|    at /.test(l)).slice(0, 3).join(' | ').slice(0, 400);

test('control: destino normal con «..» y destino «//a:80/» no tumban el servidor', async () => {
  const s = await start();
  try {
    await raw(s.port, 'GET /a/../b HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    await raw(s.port, 'GET //a:80/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    await sleep(300);
    assert.ok(await alive(s));
  } finally { await safeStop(s); }
});

test('una petición HTTP sin token a «//a:99999/» debe recibir error y el servidor debe seguir vivo', async () => {
  const s = await start();
  try {
    const r = await raw(s.port, 'GET //a:99999/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    await sleep(500);
    const ok = await alive(s);
    assert.ok(ok, `servidor muerto tras GET //a:99999/ (resp=${JSON.stringify(r.slice(0, 60))}; log=${tail(s)})`);
  } finally { await safeStop(s); }
});

test('un upgrade WebSocket sin token a «//a:99999/» debe rechazarse y el servidor debe seguir vivo', async () => {
  const s = await start();
  try {
    const key = crypto.randomBytes(16).toString('base64');
    const r = await raw(s.port, `GET //a:99999/ HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    await sleep(500);
    const ok = await alive(s);
    assert.ok(ok, `servidor muerto tras upgrade //a:99999/ (resp=${JSON.stringify(r.slice(0, 60))}; log=${tail(s)})`);
  } finally { await safeStop(s); }
});

function fakeBin() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vsis-bin-'));
  const act = path.join(d, 'act'); fs.mkdirSync(act);
  const tot = path.join(d, 'total.log'); fs.writeFileSync(tot, '');
  fs.writeFileSync(path.join(d, 'systemctl'), `#!/bin/sh\necho "$*" >> '${tot}'\ntouch '${act}/'$$\nsleep 2\nrm -f '${act}/'$$\n`, { mode: 0o755 });
  return { dir: d, act, tot };
}
function guestFile(tok) {
  const now = Date.now();
  return { id: 'vsis0001', name: 'Ana', role: 'guest', h: crypto.createHash('sha256').update(tok).digest('hex'), created: now, seen: now, expires: now + 3600e3 };
}

test('control: un invitado con «spotify status» no lanza procesos y el systemctl falso funciona', async () => {
  const fb = fakeBin(); const tok = crypto.randomBytes(16).toString('hex');
  const s = await start({ files: { 'devices.json': [guestFile(tok)] }, env: { PATH: fb.dir + ':' + process.env.PATH } });
  try {
    const g = await s.ws(tok);
    await g.rpc({ t: 'spotify', a: 'status' });
    await sleep(300);
    assert.equal(fs.readFileSync(fb.tot, 'utf8'), '');
    g.close();
  } finally { await safeStop(s); fs.rmSync(fb.dir, { recursive: true, force: true }); }
});

test('un invitado no debe poder tener varios «systemctl restart» del altavoz a la vez', async () => {
  const fb = fakeBin(); const tok = crypto.randomBytes(16).toString('hex');
  const s = await start({ files: { 'devices.json': [guestFile(tok)] }, env: { PATH: fb.dir + ':' + process.env.PATH } });
  try {
    const g = await s.ws(tok);
    for (let i = 0; i < 20; i++) g.raw.send(JSON.stringify({ t: 'spotify', a: 'restart' }));
    await sleep(1000);
    const vivos = fs.readdirSync(fb.act).length;
    const total = fs.readFileSync(fb.tot, 'utf8').split('\n').filter(Boolean).length;
    console.log('RESULT restart', JSON.stringify({ vivos, total }));
    g.close();
    assert.ok(vivos <= 1, `${vivos} procesos systemctl vivos a la vez (${total} lanzados) tras 20 mensajes de un invitado`);
  } finally { await safeStop(s); fs.rmSync(fb.dir, { recursive: true, force: true }); }
});

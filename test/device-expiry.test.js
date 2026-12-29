'use strict';
// Un aparato caducado deja de mandar por el socket que ya tenía abierto.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { start } = require('./helpers/server');

const sha = x => crypto.createHash('sha256').update(x).digest('hex');
const GST = '5c'.repeat(16);   // token falso del invitado
const sleep = ms => new Promise(r => setTimeout(r, ms));
const files = exp => ({ 'devices.json': [
  { id: 'gst0cad1', name: 'Visita caducada', role: 'guest', h: sha(GST), created: Date.now(), seen: Date.now(), expires: exp },
] });

test('un invitado caducado debe dejar de poder mandar órdenes por el /ws que abrió antes de caducar', async () => {
  const exp = Date.now() + 8000;
  const s = await start({ files: files(exp) });
  try {
    assert.ok(Date.now() < exp - 1000, 'el servidor tardó demasiado en arrancar para esta prueba');
    const g = await s.ws(GST);
    const me0 = await g.wait(m => m.t === 'me');
    assert.equal(me0.role, 'guest');
    await sleep(exp - Date.now() + 700);                  // ya caducado, mucho antes del barrido de 60 s
    const r = await g.rpc({ t: 'me' });                   // orden normal por el socket abierto
    const seen = { error: r && r.error, role: r && r.role, expiredAgoMs: Date.now() - exp, closed: g.raw.readyState !== 1 };
    g.close();
    assert.equal(r && r.error, 'acceso retirado', 'orden de un invitado ya caducado: ' + JSON.stringify(seen));
  } finally { await s.stop(); }
});

test('control: tras caducar, una conexión nueva con el mismo token se rechaza (4001)', async () => {
  const exp = Date.now() + 3000;
  const s = await start({ files: files(exp) });
  try {
    await sleep(Math.max(0, exp - Date.now()) + 500);
    const g = await s.ws(GST);
    for (let i = 0; i < 30 && !g.raw.closed; i++) await sleep(100);
    assert.equal(g.raw.closed && g.raw.closed.code, 4001);
  } finally { await s.stop(); }
});

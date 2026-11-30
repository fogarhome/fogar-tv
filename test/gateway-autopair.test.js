'use strict';
// Emparejado automático con el gateway de este equipo (remote/src/gateway/autopair.js), con `link` y `pairLocal` falsos.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createAutoPair } = require(path.join(__dirname, '..', 'remote', 'src', 'gateway', 'autopair'));

const mk = (status, results, o = {}) => {
  const lines = [], calls = { n: 0 };
  const link = { info: () => ({ status }), held: () => !!o.held };
  const pairLocal = async () => { calls.n++; const r = results[Math.min(calls.n - 1, results.length - 1)]; if (r === 'ok') { status = 'ok'; return { status: 'ok' }; } return r; };
  const rest = { ...o }; delete rest.held;
  return { ap: createAutoPair({ link, pairLocal, log: { info: m => lines.push(m) }, ...rest }), lines, calls };
};
const wait = ms => new Promise(r => setTimeout(r, ms));

test('con clave guardada o en revoked no hace nada (skipped)', async () => {
  for (const s of ['ok', 'revoked', 'down', 'rejected']) {
    const { ap, calls } = mk(s, ['ok']);
    assert.equal(await ap.once(), 'skipped');
    assert.equal(calls.n, 0);
  }
});

test('unpaired + pairLocal ok → paired y una línea de log sin la clave', async () => {
  const { ap, lines } = mk('unpaired', ['ok']);
  assert.equal(await ap.once(), 'paired');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /emparejada con el gateway de este equipo/);
});

test('sin gateway local (unreachable) start() reintenta cada retryMs hasta maxMs y para al emparejar', async () => {
  const un = { error: 'No hay un gateway en este equipo', unreachable: true };
  const { ap, calls } = mk('unpaired', [un, un, 'ok'], { retryMs: 20, maxMs: 1000 });
  ap.start();
  await wait(300);
  assert.equal(calls.n, 3);
  ap.stop();
  const b = mk('unpaired', [un], { retryMs: 20, maxMs: 100 });
  b.ap.start();
  await wait(300);
  const n = b.calls.n;
  assert.ok(n >= 3 && n <= 7, `intentos ${n}`);
  await wait(100);
  assert.equal(b.calls.n, n);
  b.ap.stop();
});

test('con failed (CLI ausente o canje rechazado) no reintenta y deja una línea de log', async () => {
  const { ap, calls, lines } = mk('unpaired', [{ error: 'secreto 123456' }], { retryMs: 10, maxMs: 1000 });
  ap.start();
  await wait(100);
  assert.equal(calls.n, 1);
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /123456/);
  ap.stop();
});

test('stop() cancela los reintentos', async () => {
  const un = { error: 'x', unreachable: true };
  const { ap, calls } = mk('unpaired', [un], { retryMs: 20, maxMs: 10000 });
  ap.start();
  await wait(50);
  ap.stop();
  const n = calls.n;
  await wait(100);
  assert.equal(calls.n, n);
});

test('dos once() a la vez crean un solo emparejado', async () => {
  let n = 0, status = 'unpaired';
  const pairLocal = async () => { n++; await wait(30); status = 'ok'; return { status }; };
  const ap = createAutoPair({ link: { info: () => ({ status }), held: () => false }, pairLocal, log: { info() {} } });
  const [a, b] = await Promise.all([ap.once(), ap.once()]);
  assert.equal(n, 1);
  assert.deepEqual([a, b], ['paired', 'paired']);
});

test('start() dos veces deja una sola cadena de reintentos', async () => {
  const un = { error: 'x', unreachable: true };
  const { ap, calls } = mk('unpaired', [un], { retryMs: 40, maxMs: 100000 });
  ap.start(); ap.start();
  await wait(130);
  ap.stop();
  // una cadena: intentos en 0, 40, 80, 120 ms (≈4); dos cadenas serían ≈8
  assert.ok(calls.n <= 5, `intentos ${calls.n}`);
});

test('en espera (hold: olvidada o retirada a propósito) no empareja aunque esté unpaired (I2)', async () => {
  const { ap, calls } = mk('unpaired', ['ok'], { held: true });
  assert.equal(await ap.once(), 'skipped');
  assert.equal(calls.n, 0);
});

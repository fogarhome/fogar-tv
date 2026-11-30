'use strict';
// Emparejado automático con el gateway de este equipo (remote/src/gateway/autopair.js), con `link` y `pairLocal` falsos.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createAutoPair } = require(path.join(__dirname, '..', 'remote', 'src', 'gateway', 'autopair'));

const mk = (status, results, o = {}) => {
  const lines = [], warns = [], calls = { n: 0 };
  const link = { info: () => ({ status }), held: () => !!o.held, manual: () => o.manual || '' };
  const pairLocal = async () => {
    calls.n++; const r = results[Math.min(calls.n - 1, results.length - 1)];
    if (r instanceof Error) throw r;
    if (r === 'ok') { status = 'ok'; return { status: 'ok' }; } return r;
  };
  const rest = { ...o }; delete rest.held; delete rest.manual;
  const log = { info: m => lines.push(m), warn: (...a) => warns.push(a.map(String).join(' ')) };
  return { ap: createAutoPair({ link, pairLocal, log, port: 8004, name: 'Salón', ...rest }), lines, warns, calls };
};
const ANNOUNCE = /^gateway: sin clave; emparejando con el gateway de este equipo \(127\.0\.0\.1:8004\) como «Salón»$/;
const wait = ms => new Promise(r => setTimeout(r, ms));
/** Espera a que se cumpla una condición (sin dormir a ciegas). */
async function until(cond, ms = 3000) {
  const t0 = Date.now();
  while (!cond()) { if (Date.now() - t0 > ms) throw new Error('timeout esperando la condición'); await wait(5); }
}

test('con clave guardada o en revoked no hace nada (skipped)', async () => {
  for (const s of ['ok', 'revoked', 'down', 'rejected']) {
    const { ap, calls } = mk(s, ['ok']);
    assert.equal(await ap.once(), 'skipped');
    assert.equal(calls.n, 0);
  }
});

test('unpaired + pairLocal ok → paired: antes avisa en el log de qué va a hacer, y nada lleva la clave', async () => {
  const { ap, lines } = mk('unpaired', ['ok']);
  assert.equal(await ap.once(), 'paired');
  assert.equal(lines.length, 2);
  assert.match(lines[0], ANNOUNCE);
  assert.match(lines[1], /emparejada con el gateway de este equipo/);
});

test('el aviso previo sale ANTES de llamar a pairLocal y una sola vez aunque reintente (I3b)', async () => {
  const un = { error: 'No hay un gateway en este equipo', unreachable: true };
  const lines = [], order = [];
  let n = 0;
  const ap = createAutoPair({ link: { info: () => ({ status: 'unpaired' }), held: () => false, manual: () => '' },
    pairLocal: async () => { order.push(`pair:${lines.length}`); return ++n < 3 ? un : { status: 'ok' }; },
    log: { info: m => lines.push(m), warn() {} }, port: 8004, name: 'Salón', retryMs: 10, maxMs: 1000 });
  ap.start();
  await until(() => n >= 3);
  ap.stop();
  assert.equal(order[0], 'pair:1', 'la línea ya estaba escrita al llamar a pairLocal');
  assert.equal(lines.filter(l => ANNOUNCE.test(l)).length, 1);
  assert.doesNotMatch(lines.join('\n'), /clave-|\b\d{6}\b/);
});

test('una excepción de pairLocal → failed (sin reintentar) y su código va al log, nunca el mensaje (I3b)', async () => {
  const e = Object.assign(new Error('salida con el código 123456 y la clave sk-secreta'), { code: 'ENOENT' });
  const { ap, calls, warns } = mk('unpaired', [e], { retryMs: 10, maxMs: 1000 });
  ap.start();
  await until(() => warns.length >= 1);
  await wait(50);
  assert.equal(calls.n, 1);
  assert.equal(warns.length, 1);
  assert.match(warns[0], /ENOENT/);
  assert.doesNotMatch(warns[0], /123456|sk-secreta/);
  ap.stop();
  const b = mk('unpaired', [new Error('x')]);
  assert.equal(await b.ap.once(), 'failed');
});

test('agotados los reintentos (maxMs) sin gateway local, lo dice una vez en el log (I3b)', async () => {
  const un = { error: 'No hay un gateway en este equipo', unreachable: true };
  const { ap, calls, lines } = mk('unpaired', [un], { retryMs: 10, maxMs: 40 });
  ap.start();
  await until(() => lines.some(l => /deja de intentar/.test(l)));
  const n = calls.n;
  await wait(60);
  assert.equal(calls.n, n, 'ya no reintenta');
  assert.equal(lines.filter(l => /deja de intentar/.test(l)).length, 1);
});

test('con una dirección escrita a mano (manual) no empareja con el gateway local (I3e)', async () => {
  const { ap, calls } = mk('unpaired', ['ok'], { manual: 'ws://otra:8004/ws/stream' });
  assert.equal(await ap.once(), 'skipped');
  assert.equal(calls.n, 0);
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
  assert.equal(lines.length, 2);                           // el aviso previo y el fallo
  assert.match(lines[1], /no se pudo emparejar sola/);
  assert.doesNotMatch(lines.join('\n'), /123456/);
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
  const ap = createAutoPair({ link: { info: () => ({ status }), held: () => false, manual: () => '' }, pairLocal, log: { info() {}, warn() {} }, port: 8004, name: 'x' });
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

// ── con el servidor de verdad (test/helpers/server.js: estado temporal, gateway en un puerto propio, nunca 127.0.0.1:8004)
const http = require('node:http');
const { start } = require('./helpers/server');
const ANNOUNCED = /gateway: sin clave; emparejando con el gateway de este equipo/;

test('el ayudante de las pruebas arranca con TV_AUTOPAIR=0: el servidor no intenta emparejarse (I3c)', async () => {
  const s = await start();
  try {
    assert.equal(s.env.TV_AUTOPAIR, '0');
    assert.notEqual(s.env.TV_GATEWAY_PORT, '8004');
    await until(() => /escuchando en http:\/\/127\.0\.0\.1:/.test(s.logs()));
    await s.get('/index.html');
    assert.doesNotMatch(s.logs(), ANNOUNCED);
  } finally { await s.stop(); }
});

test('con TV_AUTOPAIR=1 empareja solo DESPUÉS de escuchar en 127.0.0.1, y lo dice antes sin clave ni código (I3a, I3b)', async () => {
  const s = await start({ env: { TV_AUTOPAIR: '1', TV_NAME: 'Salón' } });
  try {
    await until(() => ANNOUNCED.test(s.logs()), 5000);
    const logs = s.logs();
    const at = logs.search(ANNOUNCED), up = logs.search(/escuchando en http:\/\/127\.0\.0\.1:/);
    assert.ok(up >= 0 && up < at, 'primero escucha, luego empareja');
    assert.match(logs, new RegExp(`emparejando con el gateway de este equipo \\(127\\.0\\.0\\.1:${s.env.TV_GATEWAY_PORT}\\) como «Salón»`));
  } finally { await s.stop(); }
});

test('una segunda instancia que no puede escuchar en 127.0.0.1 no empareja nada (I3a)', async () => {
  // «otra instancia» ya en el puerto: responde al ayudante, así que este no espera en vano
  const other = http.createServer((q, r) => r.end('otra')).listen(0, '127.0.0.1');
  await new Promise(r => other.once('listening', r));
  const port = String(other.address().port);
  const s = await start({ env: { TV_AUTOPAIR: '1', TV_PORT: port } });
  try {
    await until(() => /no se pudo escuchar en 127\.0\.0\.1/.test(s.logs()), 5000);
    await wait(300);   // margen para que un emparejado (si lo hubiera) llegue al log: con el arreglo nunca llega
    assert.doesNotMatch(s.logs(), ANNOUNCED);
  } finally { await s.stop(); other.close(); }
});

'use strict';
// Apagado ordenado (remote/src/core/shutdown.js): la música vuelve antes de salir, con tope de espera (I6).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { shutdown } = require(path.join(__dirname, '..', '..', 'remote', 'src', 'core', 'shutdown'));

function parts(up) {
  const calls = [];
  return {
    calls,
    o: {
      autoPair: { stop: () => calls.push('autopair') },
      notices: { stop: () => calls.push('notices') },
      androidTv: { close: () => calls.push('adb') },
      duck: { up: () => { calls.push('up'); return up(); } },
      exit: code => calls.push(`exit ${code}`),
      log: { warn: (...a) => calls.push('warn ' + a.join(' ')) },
    },
  };
}

test('espera a que la música vuelva (duck.up tarde) antes de salir', async () => {
  let release = () => {};
  const p = parts(() => new Promise(r => { release = r; }));
  const done = shutdown({ ...p.o, capMs: 5000 });
  await new Promise(r => setImmediate(r));
  assert.deepEqual(p.calls, ['autopair', 'notices', 'up'], 'aún no sale: espera a duck.up');
  release();
  await done;
  assert.deepEqual(p.calls, ['autopair', 'notices', 'up', 'adb', 'exit 0']);
});

test('un duck.up que nunca acaba no retiene el apagado más que el tope', async () => {
  const p = parts(() => new Promise(() => {}));
  const t0 = Date.now();
  await shutdown({ ...p.o, capMs: 80 });
  const ms = Date.now() - t0;
  assert.equal(p.calls.at(-1), 'exit 0');
  assert.ok(ms >= 70 && ms < 1000, `salió en ${ms} ms`);
});

test('el tope por defecto es de 1,5 s', async () => {
  const p = parts(() => new Promise(() => {}));
  const t0 = Date.now();
  await shutdown(p.o);
  const ms = Date.now() - t0;
  assert.ok(ms >= 1400 && ms < 2500, `salió en ${ms} ms`);
  assert.equal(p.calls.at(-1), 'exit 0');
});

test('un duck.up que falla (o lanza) no impide salir', async () => {
  for (const up of [() => Promise.reject(new Error('x')), () => { throw new Error('y'); }]) {
    const p = parts(up);
    await shutdown({ ...p.o, capMs: 5000 });
    assert.equal(p.calls.at(-1), 'exit 0');
  }
});

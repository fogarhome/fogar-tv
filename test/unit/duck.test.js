'use strict';
// @ts-check
const test = require('node:test');
const assert = require('node:assert/strict');
const { createDuck } = require('../../remote/src/tv/duck');

/** pw-dump con un stream de spotifyd (id 77) y otro ajeno (id 80). */
const DUMP = JSON.stringify([
  { id: 54, type: 'PipeWire:Interface:Node', info: { props: { 'media.class': 'Audio/Sink', 'node.name': 'alsa_output.hdmi' } } },
  { id: 80, type: 'PipeWire:Interface:Node', info: { props: { 'media.class': 'Stream/Output/Audio', 'application.name': 'pw-cat' } } },
  { id: 77, type: 'PipeWire:Interface:Node', info: { props: { 'media.class': 'Stream/Output/Audio', 'application.name': 'spotifyd' } } },
]);

/** run falso: guarda las llamadas; `vol` es el volumen actual del stream 77. */
function fake({ dump = DUMP, failSet = false, failDump = false } = {}) {
  const f = { calls: /** @type {string[][]} */ ([]), vol: '0.80', warns: /** @type {any[]} */ ([]) };
  f.run = async (/** @type {string} */ cmd, /** @type {string[]} */ args) => {
    f.calls.push([cmd, ...args]);
    if (cmd === 'pw-dump') { if (failDump) throw new Error('sin pipewire'); return dump; }
    if (args[0] === 'get-volume') return `Volume: ${f.vol}\n`;
    if (args[0] === 'set-volume') { if (failSet) throw new Error('nodo desaparecido'); return ''; }
    return '';
  };
  f.log = { warn: (/** @type {any[]} */ ...a) => f.warns.push(a) };
  return f;
}
const sets = (/** @type {any} */ f) => f.calls.filter((/** @type {string[]} */ c) => c[1] === 'set-volume');

test('down() guarda el volumen y baja a la cuarta parte', async () => {
  const f = fake();
  await createDuck({ run: f.run, log: f.log }).down();
  assert.deepEqual(sets(f), [['wpctl', 'set-volume', '77', '0.2000']]);
  assert.ok(f.calls.some(c => c[1] === 'get-volume' && c[2] === '77'));
});

test('down() dos veces no pisa el volumen guardado', async () => {
  const f = fake();
  const d = createDuck({ run: f.run, log: f.log });
  await d.down();
  f.vol = '0.20';                       // lo que leería ahora: ya bajado
  await d.down();
  await d.up();
  assert.equal(sets(f).length, 2);
  assert.deepEqual(sets(f)[1], ['wpctl', 'set-volume', '77', '0.8000']);
});

test('up() restaura y limpia', async () => {
  const f = fake();
  const d = createDuck({ run: f.run, log: f.log });
  await d.down(); await d.up();
  assert.deepEqual(sets(f)[1], ['wpctl', 'set-volume', '77', '0.8000']);
  await d.up();                         // ya limpio: nada más
  assert.equal(sets(f).length, 2);
});

test('up() sin down() no hace nada', async () => {
  const f = fake();
  await createDuck({ run: f.run, log: f.log }).up();
  assert.deepEqual(f.calls, []);
});

test('sin stream de spotifyd no hay nada que bajar ni restaurar', async () => {
  const f = fake({ dump: '[]' });
  const d = createDuck({ run: f.run, log: f.log });
  await d.down(); await d.up();
  assert.deepEqual(sets(f), []);
});

test('un fallo en down o en up queda en el log y no lanza', async () => {
  const a = fake({ failDump: true });
  await createDuck({ run: a.run, log: a.log }).down();
  assert.equal(a.warns.length, 1);
  const b = fake();
  const d = createDuck({ run: b.run, log: b.log });
  await d.down();
  const run = b.run;
  const d2 = createDuck({ run: async (c, ar) => { if (ar[0] === 'set-volume' && ar[2] === '0.8000') throw new Error('x'); return run(c, ar); }, log: b.log });
  await d2.down(); await d2.up();
  assert.equal(b.warns.length, 1);
  assert.doesNotMatch(JSON.stringify(b.warns), /secret/);
});

/** run con latencia y volumen real del stream 77: set-volume lo cambia. `delays` por llamada (ms), en orden. */
function slow(/** @type {number[]} */ delays = []) {
  const f = { vol: 0.8, sets: /** @type {string[]} */ ([]), n: 0, failNext: false, warns: /** @type {any[]} */ ([]) };
  const wait = (/** @type {number} */ ms) => new Promise(r => setTimeout(r, ms));
  f.run = async (/** @type {string} */ cmd, /** @type {string[]} */ args) => {
    const ms = delays[f.n++] ?? 5;
    await wait(ms);
    if (f.failNext) { f.failNext = false; throw new Error('fallo'); }
    if (cmd === 'pw-dump') return DUMP;
    if (args[0] === 'get-volume') return `Volume: ${f.vol.toFixed(2)}\n`;
    if (args[0] === 'set-volume') { f.sets.push(args[2]); f.vol = parseFloat(args[2]); }
    return '';
  };
  f.log = { warn: (/** @type {any[]} */ ...a) => f.warns.push(a) };
  return f;
}

test('up() durante un down() en curso restaura al volumen original (la música no se queda baja)', async () => {
  const f = slow();
  const d = createDuck({ run: f.run, log: f.log });
  const down = d.down();
  const up = d.up();                    // llega con el down aún esperando a pw-dump
  await Promise.all([down, up]);
  assert.deepEqual(f.sets, ['0.2000', '0.8000']);
  assert.equal(f.vol, 0.8);
});

test('dos down() concurrentes guardan el volumen original una sola vez', async () => {
  // el segundo down() leería el volumen ya bajado si no esperase al primero
  const f = slow([1, 1, 1, 40, 5]);     // llamadas 0-1: pw-dump de a y b; 2: get de a; 3: get de b (lento); 4: set de a
  const d = createDuck({ run: f.run, log: f.log });
  const a = d.down(), b = d.down();
  await Promise.all([a, b]);
  await d.up();
  assert.deepEqual(f.sets, ['0.2000', '0.8000']);
  assert.equal(f.vol, 0.8);
});

test('una llamada que falla no envenena la cola', async () => {
  const f = slow();
  const d = createDuck({ run: f.run, log: f.log });
  f.failNext = true;
  await d.down();                       // falla en pw-dump: se registra y no guarda nada
  assert.equal(f.warns.length, 1);
  await d.down(); await d.up();
  assert.deepEqual(f.sets, ['0.2000', '0.8000']);
});

test('down() con una salida de wpctl get-volume que no se entiende: avisa en el registro, no lanza ni toca el volumen (S3)', async () => {
  const f = fake();
  f.vol = 'mudo';                          // «Volume: mudo»: no hay número
  const d = createDuck({ run: f.run, log: f.log });
  await d.down();
  assert.deepEqual(sets(f), []);
  assert.equal(f.warns.length, 1);
  assert.match(String(f.warns[0][0]), /duck: .*volumen/);
  await d.up();
  assert.deepEqual(sets(f), [], 'up() tampoco: no se guardó nada');
});

'use strict';
// Procesador de avisos (remote/src/features/notices.js) con todo falso: los eventos de /events (link.onEvents), la vista,
// el altavoz, la bajada de la música (duck), los avisos sin ver (missed) y el reloj. Nada duerme a ciegas: se espera a
// que se cumpla una condición (`until`).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const createNotices = require(path.join(__dirname, '..', 'remote', 'src', 'features', 'notices'));

const NIGHT = { from: 23, to: 8 };
const IDLE_CTX = { known: false, power: null, src: null, media: 0, music: false, hour: 12 };

/** Espera a que `pred()` se cumpla (sin dormir a ciegas): falla a los 2 s. @param {() => boolean} pred */
async function until(pred, what = 'la condición') {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > 2000) throw new Error('timeout esperando ' + what);
    await new Promise(r => setTimeout(r, 1));
  }
}

/**
 * @param {{ ctx?: object, night?: any, busy?: boolean, maxWaitMs?: number, duckHangs?: boolean, duckWaitMs?: number, turnIdleMs?: number, conversation?: string | null,
 *   refresh?: (state: any) => Promise<any>, freshMs?: number }} [o]
 */
function make({ ctx = {}, night = NIGHT, busy = false, maxWaitMs = 60_000, duckHangs = false, duckWaitMs, turnIdleMs, conversation = 'c1', refresh, freshMs } = {}) {
  const subs = new Set();
  /** Todo lo que se llama, en orden, en una sola lista. */ const calls = [];
  const logs = [];
  const state = { busy, busyCalls: 0, conversation, now: 1_000_000, ctx: { ...IDLE_CTX, ...ctx } };
  const link = { onEvents: fn => { subs.add(fn); return () => subs.delete(fn); }, conversation: () => state.conversation };
  const view = {
    turn: (m, o) => calls.push(['turn', m, o]), fogar: t => calls.push(['fogar', t]), done: () => calls.push(['done']), hide: () => calls.push(['hide']),
  };
  // altavoz falso como el real: stop avisa al momento (onIdle); tras end, cuando la prueba llama a idle()
  const idles = new Set();
  let release = () => {};
  const speaker = {
    start: () => calls.push(['start']), write: pcm => calls.push(['write', pcm.length]), end: () => calls.push(['end']),
    stop: () => { calls.push(['stop']); for (const f of [...idles]) f(); },
    onIdle: fn => { idles.add(fn); return () => idles.delete(fn); },
  };
  const duck = {
    // duckHangs: down no acaba sola; la prueba la suelta con t.releaseDown() cuando quiere
    down: () => { calls.push(['down']); return duckHangs ? new Promise(r => { release = r; }) : Promise.resolve(); },
    up: () => { calls.push(['up']); return Promise.resolve(); },
  };
  const missed = { items: [], add: e => missed.items.push(e) };
  const log = { info: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')) };
  const n = createNotices({
    link, policyCtx: () => state.ctx, night, view, speaker, duck, missed, log,
    busy: () => { state.busyCalls++; return state.busy; }, pollMs: 1, maxWaitMs, now: () => state.now,
    ...(duckWaitMs !== undefined ? { duckWaitMs } : {}), ...(turnIdleMs !== undefined ? { turnIdleMs } : {}),
    ...(refresh ? { refresh: () => refresh(state) } : {}), ...(freshMs !== undefined ? { freshMs } : {}),
  });
  const emit = ev => { for (const f of [...subs]) f(ev); };
  const ev = {
    start: (id, { origin = 'push', by = null, conversation: c = 'c1' } = {}) => emit({ type: 'turn_start', turnId: id, conversation: c, origin, by }),
    token: (id, text) => emit({ type: 'token', turnId: id, conversation: 'c1', text }),
    audio: (id, bytes = 480) => emit({ type: 'audio', turnId: id, conversation: 'c1', pcm: Buffer.alloc(bytes, 1) }),
    end: (id, reason = 'complete') => emit({ type: 'turn_end', turnId: id, conversation: 'c1', reason }),
    error: id => emit({ type: 'turn_error', turnId: id, message: 'x' }),
  };
  const kinds = () => calls.map(c => c[0]);
  const idle = () => { for (const f of [...idles]) f(); };
  return { n, ev, emit, calls, kinds, logs, state, missed, idle, subs, releaseDown: () => release() };
}

const has = (t, k) => t.kinds().includes(k);
const tick = () => new Promise(r => setImmediate(r));

test('un push en reposo pinta tarjeta y suena', async () => {
  const t = make();
  t.ev.start('a'); t.ev.token('a', 'Ha llegado '); t.ev.token('a', 'el paquete.');
  t.ev.audio('a'); t.ev.audio('a');
  t.ev.end('a');
  await until(() => has(t, 'end'), 'speaker.end');
  assert.deepEqual(t.calls.filter(c => c[0] === 'turn'), [['turn', 'panel', { voice: false }]]);
  assert.deepEqual(t.calls.filter(c => c[0] === 'fogar').at(-1), ['fogar', 'Ha llegado el paquete.']);
  assert.deepEqual(t.kinds().filter(k => ['start', 'write', 'end'].includes(k)), ['start', 'write', 'write', 'end']);
  assert.ok(!has(t, 'done'), 'la tarjeta espera a que acabe de sonar');
  assert.ok(!has(t, 'down') && !has(t, 'up'), 'sin música no se toca el volumen');
  t.idle();
  assert.equal(t.kinds().at(-1), 'done');
  assert.deepEqual(t.missed.items, []);
  assert.ok(!t.logs.some(l => /paquete/.test(l)), 'el texto del aviso nunca va al registro');
});

test('speak-duck baja la música antes del primer frame y la sube al acabar', async () => {
  const t = make({ ctx: { music: true } });
  t.ev.start('a'); t.ev.token('a', 'Hola.'); t.ev.audio('a');
  await until(() => has(t, 'write'), 'el primer frame');
  const k = t.kinds();
  assert.ok(k.indexOf('down') < k.indexOf('start') && k.indexOf('start') < k.indexOf('write'), k.join(','));
  t.ev.audio('a'); t.ev.end('a');
  await until(() => has(t, 'end'));
  assert.ok(!has(t, 'up'), 'aún suena');
  t.idle();
  assert.deepEqual(t.kinds().slice(-2).sort(), ['done', 'up']);
  assert.equal(t.kinds().filter(x => x === 'up').length, 1);
});

test('speak-duck: si bajar la música se atasca, habla igual pasado el tope y la sube al acabar', async () => {
  const t = make({ ctx: { music: true }, duckHangs: true, duckWaitMs: 20 });
  t.ev.start('a'); t.ev.token('a', 'Hola.'); t.ev.audio('a'); t.ev.end('a');
  await until(() => has(t, 'end'), 'la voz pese al duck atascado');
  assert.deepEqual(t.kinds().filter(k => ['down', 'start', 'write', 'end'].includes(k)), ['down', 'start', 'write', 'end']);
  t.idle();
  assert.ok(has(t, 'up'));
});

test('de noche y con Netflix solo tarjeta, sin altavoz', async () => {
  for (const ctx of [{ hour: 23 }, { hour: 3, music: true }, { media: 1 }]) {
    const t = make({ ctx });
    t.ev.start('a'); t.ev.token('a', 'Aviso.'); t.ev.audio('a'); t.ev.end('a');
    await until(() => has(t, 'done'), 'la tarjeta');
    assert.ok(['start', 'write', 'end', 'stop', 'down', 'up'].every(k => !has(t, k)), JSON.stringify(ctx) + ': ' + t.kinds().join(','));
    assert.deepEqual(t.calls.find(c => c[0] === 'fogar'), ['fogar', 'Aviso.']);
    // con vídeo en marcha la tarjeta va en la isla, como un turno propio
    assert.equal(t.calls.find(c => c[0] === 'turn')[1], ctx.media === 1 ? 'island' : 'panel');
    assert.deepEqual(t.missed.items, []);
  }
});

test('sin noche configurada (null) habla a cualquier hora', async () => {
  const t = make({ ctx: { hour: 3 }, night: null });
  t.ev.start('a'); t.ev.token('a', 'x'); t.ev.audio('a'); t.ev.end('a');
  await until(() => has(t, 'end'));
  assert.ok(has(t, 'start'));
});

test('con la tele en TDT guarda en missed y no pinta', async () => {
  const t = make({ ctx: { known: true, power: 'on', src: 'tv' } });
  t.ev.start('a'); t.ev.token('a', 'Ha llegado '); t.ev.audio('a'); t.ev.token('a', 'el paquete.');
  assert.deepEqual(t.missed.items, [], 'se guarda al acabar el turno, entero');
  t.ev.end('a');
  await tick();
  assert.deepEqual(t.missed.items, [{ text: 'Ha llegado el paquete.', conversation: 'c1' }]);
  assert.deepEqual(t.calls, [], 'nada en la tele: ni tarjeta ni voz ni música');
  assert.ok(!t.logs.some(l => /paquete/.test(l)));
});

test('tele sin lectura con TV_ADB guarda en missed', async () => {
  for (const ctx of [{ known: true, power: null, src: null }, { known: true, power: 'off', src: null }]) {
    const t = make({ ctx });
    t.ev.start('a'); t.ev.token('a', 'Aviso.'); t.ev.end('a');
    assert.deepEqual(t.missed.items, [{ text: 'Aviso.', conversation: 'c1' }], JSON.stringify(ctx));
    assert.deepEqual(t.calls, []);
  }
});

test('un aviso vacío no pinta nada ni entra en missed', async () => {
  const t = make();
  t.ev.start('a'); t.ev.token('a', '  '); t.ev.end('a');
  const u = make({ ctx: { known: true, power: 'on', src: 'tv' } });
  u.ev.start('b'); u.ev.end('b');
  await tick();
  assert.deepEqual(t.calls, []);
  assert.deepEqual(u.missed.items, []);
  // la cola sigue: el siguiente se enseña
  t.ev.start('c'); t.ev.token('c', 'Otro.'); t.ev.end('c');
  await until(() => has(t, 'done'));
});

test('un turno de otro aparato se pinta sin voz y nunca va a missed', async () => {
  const by = { deviceId: 'd2', name: 'Móvil de Ana', self: false };
  const t = make();
  t.ev.start('a', { origin: 'user', by }); t.ev.token('a', 'Pongo jazz.'); t.ev.audio('a'); t.ev.end('a');
  await until(() => has(t, 'done'));
  assert.deepEqual(t.kinds(), ['turn', 'fogar', 'done']);
  // con Fogar TV detrás (TDT) no se enseña ni se guarda
  const u = make({ ctx: { known: true, power: 'on', src: 'tv' } });
  u.ev.start('a', { origin: 'user', by }); u.ev.token('a', 'Pongo jazz.'); u.ev.end('a');
  await tick();
  assert.deepEqual(u.calls, []); assert.deepEqual(u.missed.items, []);
  // de otra conversación, o sin sesión de voz abierta, se ignora
  const w = make();
  w.ev.start('a', { origin: 'user', by, conversation: 'c2' }); w.ev.token('a', 'x'); w.ev.end('a');
  const x = make({ conversation: null });
  x.ev.start('a', { origin: 'user', by }); x.ev.token('a', 'x'); x.ev.end('a');
  await tick();
  assert.deepEqual(w.calls, []); assert.deepEqual(x.calls, []);
});

test('by.self true se descarta', async () => {
  for (const origin of ['user', 'push']) {
    const t = make();
    t.ev.start('a', { origin, by: { deviceId: 'me', name: 'Salón', self: true } }); t.ev.token('a', 'x'); t.ev.audio('a'); t.ev.end('a');
    await tick();
    assert.deepEqual(t.calls, [], origin); assert.deepEqual(t.missed.items, []);
  }
});

test('un turn_id repetido tras resync no se repite (Review Focus 2)', async () => {
  const t = make();
  const once = () => { t.ev.start('a'); t.ev.token('a', 'Hola.'); t.ev.audio('a'); t.ev.end('a'); };
  once();
  await until(() => has(t, 'end')); t.idle();
  t.emit({ type: 'resync', conversation: 'c1' });
  once();
  await tick(); await tick();
  assert.equal(t.kinds().filter(k => k === 'turn').length, 1);
  assert.equal(t.kinds().filter(k => k === 'start').length, 1);
  // y en missed tampoco entra dos veces
  const u = make({ ctx: { known: true, power: null, src: null } });
  for (let i = 0; i < 2; i++) { u.ev.start('b'); u.ev.token('b', 'Aviso.'); u.ev.end('b'); u.emit({ type: 'resync' }); }
  assert.equal(u.missed.items.length, 1);
});

test('un aviso ya tratado no se repite tras una reanudación larga (más avisos que los 50 de antes)', () => {
  const u = make({ ctx: { known: true, power: null, src: null } });
  const one = id => { u.ev.start(id); u.ev.token(id, 'Aviso ' + id + '.'); u.ev.end(id); };
  for (let i = 0; i < 300; i++) one('t' + i);
  u.emit({ type: 'resync' });
  one('t0');
  assert.equal(u.missed.items.length, 300, 'el primero no vuelve a entrar');
});

test('con busy() espera y no habla encima (Review Focus 3)', async () => {
  const t = make({ busy: true });
  t.ev.start('a'); t.ev.token('a', 'Hola.'); t.ev.audio('a'); t.ev.audio('a'); t.ev.end('a');
  const seen = t.state.busyCalls;
  await until(() => t.state.busyCalls >= seen + 5, 'varias comprobaciones de busy');
  assert.deepEqual(t.calls, [], 'mientras la tele está ocupada, nada: ni tarjeta ni voz');
  t.state.busy = false;
  await until(() => has(t, 'end'), 'el aviso al quedar libre');
  assert.deepEqual(t.kinds(), ['turn', 'fogar', 'start', 'write', 'write', 'end'], 'el audio guardado suena entero');
  t.idle();
  assert.equal(t.kinds().at(-1), 'done');
});

test('dos avisos seguidos van en orden: el segundo espera a que el primero acabe de sonar', async () => {
  const t = make();
  t.ev.start('a'); t.ev.token('a', 'Uno.'); t.ev.audio('a');
  t.ev.start('b'); t.ev.token('b', 'Dos.'); t.ev.audio('b'); t.ev.end('b');
  t.ev.end('a');
  await until(() => has(t, 'end'));
  assert.deepEqual(t.calls.filter(c => c[0] === 'fogar'), [['fogar', 'Uno.']]);
  t.idle();
  await until(() => t.kinds().filter(k => k === 'end').length === 2, 'el segundo');
  assert.deepEqual(t.calls.filter(c => c[0] === 'fogar').map(c => c[1]), ['Uno.', 'Dos.']);
  assert.equal(t.kinds().filter(k => k === 'write').length, 2);
});

test('pasado maxWaitMs sale como tarjeta sin voz', async () => {
  const t = make({ busy: true, maxWaitMs: 60_000, ctx: { music: true } });
  t.ev.start('a'); t.ev.token('a', 'Hola.'); t.ev.audio('a'); t.ev.end('a');
  t.state.now += 60_000;
  const seen = t.state.busyCalls;
  await until(() => t.state.busyCalls >= seen + 2);
  assert.deepEqual(t.calls, [], 'sigue sin pisar el turno propio');
  t.state.busy = false;
  await until(() => has(t, 'done'), 'la tarjeta');
  assert.deepEqual(t.kinds(), ['turn', 'fogar', 'done']);
  // el audio que llegue tarde de ese turno ya no suena
  t.ev.audio('a'); await tick();
  assert.ok(!has(t, 'write'));
});

test('turn_error devuelve altavoz y música', async () => {
  const t = make({ ctx: { music: true } });
  t.ev.start('a'); t.ev.token('a', 'Hola.'); t.ev.audio('a');
  await until(() => has(t, 'write'));
  t.ev.error('a');
  assert.ok(has(t, 'stop'), 'el altavoz se corta');
  assert.equal(t.kinds().filter(k => k === 'up').length, 1, 'la música vuelve, una vez');
  t.ev.audio('a'); t.ev.end('a'); await tick();
  assert.equal(t.kinds().filter(k => k === 'write').length, 1, 'lo que llegue después del error se ignora');
  assert.ok(!has(t, 'end'));
  // la cola no se atasca
  t.ev.start('b'); t.ev.token('b', 'Otro.'); t.ev.end('b');
  await until(() => t.calls.some(c => c[0] === 'fogar' && c[1] === 'Otro.'));
});

test('turn_error mientras se baja la música: no arranca la voz y la música vuelve', async () => {
  const t = make({ ctx: { music: true }, duckHangs: true, duckWaitMs: 60_000 });
  t.ev.start('a'); t.ev.audio('a');
  assert.ok(has(t, 'down'));
  t.ev.error('a');
  assert.ok(has(t, 'up'));
  t.releaseDown();                             // la bajada acaba después del error: no debe arrancar nada
  await tick(); await tick();
  assert.ok(!has(t, 'start') && !has(t, 'write'));
});

test('un turno propio que corta el aviso (stop del altavoz): sube la música y no vuelve a escribir', async () => {
  const t = make({ ctx: { music: true } });
  t.ev.start('a'); t.ev.token('a', 'Hola.'); t.ev.audio('a');
  await until(() => has(t, 'write'));
  t.state.busy = true;
  t.idle();                                    // talk.js para el altavoz (silence → stop → onIdle)
  assert.equal(t.kinds().filter(k => k === 'up').length, 1);
  const n = t.calls.length;
  t.ev.audio('a'); t.ev.end('a'); await tick();
  assert.equal(t.kinds().filter(k => k === 'write').length, 1);
  assert.ok(!has(t, 'end'), 'el end sería del altavoz del turno propio');
  assert.deepEqual(t.calls.slice(n), [], 'ni fogar ni done: la vista ya es del turno propio');
});

test('stop() deja altavoz y música como estaban y deja de escuchar', async () => {
  const t = make({ ctx: { music: true } });
  t.ev.start('a'); t.ev.token('a', 'Hola.'); t.ev.audio('a');
  await until(() => has(t, 'write'));
  t.n.stop();
  assert.ok(has(t, 'stop') && has(t, 'up'));
  assert.equal(t.subs.size, 0);
  const n = t.calls.length;
  t.idle(); await tick();
  assert.equal(t.calls.length, n);
});

test('un turno que no acaba nunca no atasca la cola (plazo sin eventos)', async () => {
  const t = make({ turnIdleMs: 20 });
  t.ev.start('a'); t.ev.token('a', 'Uno.');
  t.ev.start('b'); t.ev.token('b', 'Dos.'); t.ev.end('b');
  await until(() => t.calls.some(c => c[0] === 'fogar' && c[1] === 'Dos.'), 'el segundo aviso');
  // y un miss sin turn_end se guarda con lo que llegó
  const u = make({ turnIdleMs: 20, ctx: { known: true, power: 'on', src: 'tv' } });
  u.ev.start('a'); u.ev.token('a', 'Aviso.');
  await until(() => u.missed.items.length === 1);
});

test('si la tele se ocupa mientras baja la música, el aviso sigue sin voz (no reintenta con cada frame)', async () => {
  const t = make({ ctx: { music: true }, duckHangs: true, duckWaitMs: 60_000 });
  t.ev.start('a'); t.ev.token('a', 'Hola.'); t.ev.audio('a');
  t.state.busy = true;
  t.releaseDown();
  await until(() => has(t, 'up'), 'la música de vuelta');
  const n = t.calls.length;
  t.ev.audio('a'); t.ev.audio('a'); t.ev.token('a', ' Más.'); t.ev.end('a'); await tick();
  assert.equal(t.kinds().filter(k => k === 'down').length, 1);
  assert.ok(!has(t, 'start') && !has(t, 'write'));
  assert.deepEqual(t.calls.slice(n), [], 'cede la vista al turno propio: ni fogar ni done');
});

test('card activo y el usuario abre un turno: los tokens y el final del aviso ya no tocan la vista (ni fogar ni done)', async () => {
  const t = make({ ctx: { media: 1 } });       // con vídeo: solo tarjeta
  t.ev.start('a'); t.ev.token('a', 'Aviso ');
  t.ev.start('b'); t.ev.token('b', 'Segundo.'); t.ev.end('b');
  assert.deepEqual(t.kinds(), ['turn', 'fogar'], 'el primero, activo; el segundo, en la cola');
  t.state.busy = true;                         // el usuario pulsa el micro: talk.js abre su intercambio
  const n = t.calls.length;
  t.ev.token('a', 'segunda parte'); t.ev.audio('a'); t.ev.end('a'); await tick();
  assert.deepEqual(t.calls.slice(n), [], 'nada del aviso encima del turno propio');
  assert.ok(!t.logs.some(l => /segunda parte/.test(l)));
  // el hueco queda libre: el siguiente sale cuando la tele vuelve a estar libre
  t.state.busy = false;
  await until(() => t.calls.some(c => c[0] === 'fogar' && c[1] === 'Segundo.'), 'el aviso siguiente');
  assert.deepEqual(t.calls.slice(n).map(c => c[0]), ['turn', 'fogar', 'done']);
  assert.deepEqual(t.missed.items, [], 'ceder no lo manda a «sin ver»');
});

test('voz cortada por un turno propio: el aviso cede la vista', async () => {
  const t = make({ ctx: { music: true } });
  t.ev.start('a'); t.ev.token('a', 'Hola.'); t.ev.audio('a');
  t.ev.start('b'); t.ev.token('b', 'Otro.'); t.ev.end('b');
  await until(() => has(t, 'write'));
  t.state.busy = true;
  t.idle();                                    // el turno propio coge el altavoz (silence → stop → onIdle)
  const n = t.calls.length;
  t.ev.token('a', ' Y más.'); t.ev.audio('a'); t.ev.end('a'); t.idle(); await tick();
  assert.deepEqual(t.calls.slice(n), [], 'ni vista, ni altavoz, ni música');
  assert.equal(t.kinds().filter(k => k === 'up').length, 1, 'la música vuelve una sola vez');
  assert.deepEqual(t.missed.items, []);
  t.state.busy = false;
  await until(() => t.calls.some(c => c[0] === 'fogar' && c[1] === 'Otro.'), 'el hueco quedó libre');
});

test('con Chrome caído (screen false) el aviso va a «sin ver» y no pinta ni suena (I5)', async () => {
  const t = make({ ctx: { screen: false, music: true } });
  t.ev.start('a'); t.ev.token('a', 'Aviso.'); t.ev.audio('a'); t.ev.end('a');
  await tick();
  assert.deepEqual(t.missed.items, [{ text: 'Aviso.', conversation: 'c1' }]);
  assert.deepEqual(t.calls, [], 'nada en la tele: ni tarjeta ni voz ni música');
});

test('en la cola se vuelve a decidir al salir: si ya hay vídeo, solo tarjeta (sin voz ni música) (I4)', async () => {
  const t = make({ busy: true, ctx: { music: true } });                  // al llegar: speak-duck
  t.ev.start('a'); t.ev.token('a', 'Hola.'); t.ev.audio('a'); t.ev.end('a');
  await until(() => t.state.busyCalls >= 2, 'que espere en la cola');
  t.state.ctx = { ...t.state.ctx, media: 1 };                             // el turno propio fue «pon Netflix»
  t.state.busy = false;
  await until(() => has(t, 'done'), 'la tarjeta');
  assert.deepEqual(t.kinds(), ['turn', 'fogar', 'done']);
  assert.equal(t.calls.find(c => c[0] === 'turn')[1], 'island', 'con vídeo, en la isla');
  assert.deepEqual(t.missed.items, []);
});

test('en la cola se vuelve a decidir al salir: si la tele pasó a TDT, a «sin ver» y nada en pantalla (I4)', async () => {
  const t = make({ busy: true });
  t.ev.start('a'); t.ev.token('a', 'Aviso.'); t.ev.audio('a'); t.ev.end('a');
  await until(() => t.state.busyCalls >= 2, 'que espere en la cola');
  t.state.ctx = { ...t.state.ctx, known: true, power: 'on', src: 'tv' };
  t.state.busy = false;
  await until(() => t.missed.items.length === 1, 'que vaya a «sin ver»');
  assert.deepEqual(t.missed.items, [{ text: 'Aviso.', conversation: 'c1' }]);
  assert.deepEqual(t.calls, [], 'ni tarjeta ni voz ni música');
  // la cola sigue: el siguiente (con Fogar TV ya delante) se enseña
  t.state.ctx = { ...t.state.ctx, src: 'fogar' };
  t.ev.start('b'); t.ev.token('b', 'Otro.'); t.ev.end('b');
  await until(() => has(t, 'done'));
});

test('en la cola, si se apaga antes de su turn_end, va a «sin ver» al acabar el turno (I4)', async () => {
  const t = make({ busy: true });
  t.ev.start('a'); t.ev.token('a', 'Uno ');
  await until(() => t.state.busyCalls >= 2, 'que espere en la cola');
  t.state.ctx = { ...t.state.ctx, known: true, power: 'off', src: null };
  t.state.busy = false;
  await until(() => t.logs.some(l => /a → miss al salir de la cola/.test(l)), 'la nueva decisión');
  assert.deepEqual(t.missed.items, [], 'aún no: espera al turn_end, como un «miss» desde el principio');
  t.ev.token('a', 'dos.'); t.ev.audio('a'); t.ev.end('a');
  assert.deepEqual(t.missed.items, [{ text: 'Uno dos.', conversation: 'c1' }]);
  assert.deepEqual(t.calls, []);
});

test('en la cola con la situación igual, sale como estaba decidido (habla) (I4)', async () => {
  const t = make({ busy: true, ctx: { music: true } });
  t.ev.start('a'); t.ev.token('a', 'Hola.'); t.ev.audio('a'); t.ev.end('a');
  await until(() => t.state.busyCalls >= 2, 'que espere en la cola');
  t.state.busy = false;
  await until(() => has(t, 'end'), 'la voz');
  assert.deepEqual(t.kinds().filter(k => ['down', 'start', 'write', 'end'].includes(k)), ['down', 'start', 'write', 'end']);
});

test('el audio guardado en la cola tiene tope (~2 min) (I4)', async () => {
  const t = make({ busy: true });
  t.ev.start('a'); t.ev.token('a', 'Largo.');
  const MB = 1024 * 1024;
  for (let i = 0; i < 7; i++) t.ev.audio('a', MB);
  t.ev.end('a');
  t.state.busy = false;
  await until(() => has(t, 'end'), 'la voz');
  const written = t.calls.filter(c => c[0] === 'write').reduce((a, c) => a + c[1], 0);
  assert.ok(written <= 24_000 * 2 * 120, `escrito ${written}`);
  assert.equal(written, 5 * MB, 'lo que cabía, entero');
});

// ───────── avisos guardados del gateway (say / close)
const saved = (o = {}) => ({ id: 'n1', conversation: '', text: 'Temporizador terminado: pasta', timer: true, silent: false,
  voice: async function* () { yield Buffer.alloc(480, 1); }, ...o });

test('un temporizador guardado de noche y con vídeo: la tarjeta va antes que la voz, y suena', async () => {
  const t = make({ ctx: { hour: 2, media: 1 } });
  let painted = false;
  t.n.say(saved({ voice: async function* () { painted = has(t, 'fogar'); yield Buffer.alloc(480, 1); } }));
  await until(() => has(t, 'end'), 'speaker.end');
  assert.equal(painted, true);
  t.idle();
  await until(() => has(t, 'done'), 'done');
  assert.deepEqual(t.missed.items, []);
});

test('un recordatorio guardado de noche, y uno que no suena aquí: solo tarjeta, sin pedir la voz', async () => {
  for (const o of [{ timer: false }, { silent: true }]) {
    const t = make({ ctx: { hour: 2 } });
    let asked = false;
    await t.n.say(saved({ ...o, voice: async function* () { asked = true; yield Buffer.alloc(2); } }));
    await until(() => has(t, 'done'), 'done');
    assert.deepEqual([asked, has(t, 'start'), has(t, 'fogar')], [false, false, true]);
  }
});

test('un aviso guardado con la tele apagada ni se ve ni se copia a «sin ver» (ya está en su lista)', async () => {
  const t = make({ ctx: { known: true, power: 'off' } });
  await t.n.say(saved());
  assert.deepEqual([t.calls, t.missed.items], [[], []]);
});

test('atendido en otro aparato mientras suena: se corta y su tarjeta se va; con la tele ya de un turno propio, no se toca nada', async () => {
  for (const busy of [false, true]) {
    const t = make();
    t.n.say(saved({ voice: async function* () { yield Buffer.alloc(480, 1); await new Promise(() => {}); } }));
    await until(() => has(t, 'write'), 'que suene');
    t.state.busy = busy;
    t.n.close('n1');
    assert.deepEqual([has(t, 'stop'), has(t, 'done')], [!busy, !busy]);
  }
});

test('un temporizador que esperó a que acabara una conversación larga sigue sonando', async () => {
  const t = make({ busy: true, maxWaitMs: 10 });
  t.n.say(saved());
  await tick();
  t.state.now += 60_000; t.state.busy = false;
  await until(() => has(t, 'end'), 'speaker.end');
});

// ───────── antes de decidir, la tele de verdad (refresh), con tope corto (freshMs)
test('antes de decidir mira la tele de verdad: un vídeo que suena sin que nadie lo supiera → solo tarjeta', async () => {
  // la foto vieja (sin mandos, nadie sondeaba) dice que no hay vídeo; la lectura de ahora, que suena
  const t = make({ refresh: async st => { await new Promise(r => setTimeout(r, 5)); st.ctx = { ...st.ctx, media: 1 }; } });
  t.ev.start('a'); t.ev.token('a', 'Ha llegado el paquete.'); t.ev.audio('a'); t.ev.end('a');
  await until(() => has(t, 'done'), 'la tarjeta acabada');
  assert.ok(t.logs.some(l => l.includes('aviso a → card')), t.logs.join('\n'));
  assert.ok(!has(t, 'start') && !has(t, 'write'), 'no habla encima del vídeo');
  assert.deepEqual(t.calls.find(c => c[0] === 'fogar'), ['fogar', 'Ha llegado el paquete.']);
});

test('lo que llega mientras se lee la tele (texto, audio y su fin) no se pierde: habla entero', async () => {
  let done;
  const t = make({ refresh: () => new Promise(r => { done = r; }) });
  t.ev.start('a'); t.ev.token('a', 'Hola'); t.ev.audio('a'); t.ev.audio('a'); t.ev.end('a');
  await tick();
  assert.equal(t.calls.length, 0, 'aún sin decidir: nada en la tele');
  done();
  await until(() => has(t, 'end'), 'speaker.end');
  assert.deepEqual(t.kinds().filter(k => k === 'write').length, 2, 'los dos trozos de audio');
  assert.ok(has(t, 'fogar'));
});

test('si la lectura de la tele no acaba, el aviso no se queda colgado: tope corto y lo último que se sabe', async () => {
  const t = make({ refresh: () => new Promise(() => {}), freshMs: 30 });
  const t0 = Date.now();
  t.ev.start('a'); t.ev.token('a', 'Hola'); t.ev.audio('a'); t.ev.end('a');
  await until(() => has(t, 'end'), 'speaker.end');
  assert.ok(Date.now() - t0 < 1000, 'decidido al tope');
  assert.ok(t.logs.some(l => l.includes('aviso a → speak')));
});

test('si la lectura de la tele falla, se decide con lo último que se sabe', async () => {
  const t = make({ ctx: { media: 1 }, refresh: async () => { throw new Error('cdp caído'); } });
  t.ev.start('a'); t.ev.token('a', 'Hola'); t.ev.end('a');
  await until(() => has(t, 'done'), 'la tarjeta acabada');
  assert.ok(t.logs.some(l => l.includes('aviso a → card')));
  assert.ok(t.logs.some(l => l.includes('lectura de la tele con error')));
});

test('con lecturas que tardan distinto, los avisos salen en orden de llegada', async () => {
  const waits = [40, 1];
  const t = make({ refresh: () => new Promise(r => setTimeout(r, waits.shift())) });
  t.ev.start('a'); t.ev.token('a', 'Primero'); t.ev.end('a');
  t.ev.start('b'); t.ev.token('b', 'Segundo'); t.ev.end('b');
  await until(() => t.calls.filter(c => c[0] === 'fogar').length === 2 || t.logs.filter(l => / → /.test(l)).length === 2, 'los dos decididos');
  const order = t.logs.filter(l => / → /.test(l)).map(l => l.match(/aviso (\w) →/)[1]);
  assert.deepEqual(order, ['a', 'b']);
});

test('un aviso quitado mientras se lee la tele no sale', async () => {
  let done;
  const t = make({ refresh: () => new Promise(r => { done = r; }) });
  t.ev.start('a'); t.ev.token('a', 'Hola'); t.ev.error('a');
  done(); await tick(); await tick();
  assert.equal(t.calls.length, 0);
  assert.equal(t.missed.items.length, 0);
});

test('aviso guardado (say): espera a la lectura antes de pedir la voz, y con un vídeo sonando no la pide', async () => {
  const t = make({ refresh: async st => { st.ctx = { ...st.ctx, media: 1 }; } });
  let asked = 0;
  await t.n.say({ id: 'x', conversation: 'c1', text: 'Recoge la ropa', timer: false, silent: false, voice: async function* () { asked++; yield Buffer.alloc(48); } });
  await until(() => has(t, 'done'), 'la tarjeta acabada');
  assert.equal(asked, 0, 'solo tarjeta: la voz no se pide');
});

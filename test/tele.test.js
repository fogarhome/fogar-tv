'use strict';
// Capacidad «tele» con una tele falsa: sondeo, órdenes power/src/tvkey, siempre a Fogar TV al encender y ensureFogar.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const createTele = require('../remote/src/features/tele');
const { SCREEN } = createTele;
const { start } = require('./helpers/server');

const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); };

/** Tele falsa con estado programable (`st`); `fail` hace fallar todo como adb caído. */
function fakeTv() {
  const calls = [];
  const no = () => { throw new Error('La tele no responde'); };
  const tv = {
    calls, offs: [], fail: false, st: { power: 'on', src: 'fogar', vol: 22, muted: false },
    async status() { if (tv.fail) no(); return { ...tv.st }; },
    async power(on, to) { calls.push('power:' + on + (to === 'tv' || to === 'tdt' ? ':' + to : '')); if (tv.fail) no(); if (tv.wakes !== false) tv.st = { ...tv.st, power: on ? 'on' : 'off', src: on ? tv.st.src : null }; },
    async toFogar() { calls.push('toFogar'); if (tv.fail) no(); },
    async toTv() { calls.push('toTv'); if (tv.fail) no(); },
    async key(k) { calls.push('key:' + k); if (tv.fail) no(); },
    hasTdt: true,
    async toTdt() { calls.push('toTdt'); if (tv.fail) no(); tv.st = { ...tv.st, src: 'tv' }; },
    async digits(n) { calls.push('digits:' + n); if (tv.fail) no(); },
    wakes: true,
  };
  return tv;
}

function setup(t, { watched = false, onOff = null } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const tv = fakeTv();
  const state = { vol: null, muted: false, tv: null };
  const seen = { bc: 0, logs: /** @type {string[]} */ ([]), throwOnce: false };
  const tele = createTele({
    tv, state, watched: () => watched,
    broadcast: () => { seen.bc++; if (seen.throwOnce) { seen.throwOnce = false; throw new Error('difusión rota'); } },
    pause: async () => { tv.calls.push('pause'); }, onOff: onOff || (() => tv.offs.push('off')), log: { info: m => seen.logs.push(m) },
  });
  const step = async ms => { t.mock.timers.tick(ms); await flush(); };
  const cmd = (t2, m = {}) => tele.commands.find(c => c.t === t2).run(m);
  return { tv, state, seen, tele, step, cmd };
}

test('power off: pausa, apaga, lee el estado y difunde', async t => {
  const { tv, state, seen, cmd } = setup(t);
  const r = await cmd('power', { on: false });
  assert.deepEqual(tv.calls, ['pause', 'power:false']);
  assert.deepEqual(state.tv, { power: 'off', src: null });
  assert.deepEqual(r, { tv: { power: 'off', src: null } });
  assert.ok(seen.bc > 0);
});

test('sondeo off, on, on (tv), on (tv): a Fogar TV una sola vez', async t => {
  const { tv, tele, step } = setup(t);
  tv.st = { ...tv.st, power: 'off', src: null };
  tele.start(); await flush();
  tv.st = { ...tv.st, power: 'on', src: 'tv' }; await step(15000);
  await step(15000); await step(15000);
  assert.equal(tv.calls.filter(c => c === 'toFogar').length, 1);
});

test('sondeo off, null, on (reposo profundo): a Fogar TV una vez', async t => {
  const { tv, tele, step } = setup(t);
  tv.st = { ...tv.st, power: 'off', src: null };
  tele.start(); await flush();
  tv.st = { ...tv.st, power: null, src: null }; await step(15000);
  tv.st = { ...tv.st, power: 'on', src: 'tv' }; await step(15000);
  assert.equal(tv.calls.filter(c => c === 'toFogar').length, 1);
});

test('arranque con la tele ya encendida (null, on): no salta', async t => {
  const { tv, tele, step } = setup(t);
  tv.st = { ...tv.st, power: null, src: null };
  tele.start(); await flush();
  tv.st = { ...tv.st, power: 'on', src: 'tv' }; await step(15000);
  assert.equal(tv.calls.filter(c => c === 'toFogar').length, 0);
});

test('src tv pausa y pasa a la tele; tecla no válida', async t => {
  const { tv, cmd } = setup(t);
  await cmd('src', { s: 'tv' });
  assert.deepEqual(tv.calls, ['pause', 'toTv']);
  assert.deepEqual(await cmd('tvkey', { k: 'rm' }), { error: 'tecla no válida' });
  assert.deepEqual(await cmd('tvkey', { k: 'constructor' }), { error: 'tecla no válida' });
});

test('el sondeo va cada 3 s con mandos y cada 15 s sin ellos', async t => {
  for (const [watched, ms] of [[true, 3000], [false, 15000]]) {
    await t.test(`watched ${watched}`, async t2 => {
      const { tv, tele, step } = setup(t2, { watched });
      let n = 0; const st = tv.status; tv.status = async () => { n++; return st(); };
      tele.start(); await flush();
      await step(ms - 1); assert.equal(n, 1);
      await step(1); assert.equal(n, 2);
    });
  }
});

test('un sondeo con otro volumen lo pone en el estado y difunde', async t => {
  const { tv, state, seen, tele, step } = setup(t);
  tele.start(); await flush();
  assert.equal(state.vol, 22);
  const bc = seen.bc;
  await step(15000); assert.equal(seen.bc, bc, 'sin cambios no difunde');
  tv.st = { ...tv.st, vol: 30 }; await step(15000);
  assert.equal(state.vol, 30);
  assert.equal(seen.bc, bc + 1);
});

test('un fallo al difundir no para el sondeo', async t => {
  const { tv, state, seen, tele, step } = setup(t);
  seen.throwOnce = true;
  tele.start(); await flush();
  assert.equal(seen.throwOnce, false, 'la primera difusión falló');
  tv.st = { ...tv.st, vol: 40 }; await step(15000);
  assert.equal(state.vol, 40);
  tv.st = { ...tv.st, vol: 41 }; await step(15000);
  assert.equal(state.vol, 41, 'sigue sondeando');
});

test('withScreen lee al momento: guardada encendida, apagada de verdad → enciende', async t => {
  const { tv, tele, step } = setup(t);
  tele.start(); await flush();                    // guardado: on / fogar
  await step(5000);                               // ya no es reciente (sin mandos, el sondeo va cada 15 s)
  tv.st = { ...tv.st, power: 'off', src: null };  // apagada con el mando original, sin sondeo todavía
  const [nav] = tele.withScreen([{ t: 'nav', run: () => ({ ok: 1 }) }], new Set(['nav']));
  const p = nav.run({ t: 'nav' }, /** @type {any} */ ({}));
  await flush();
  assert.deepEqual(tv.calls, ['pause', 'power:true'], 'el apagado de fuera también pausa');
  tv.st = { ...tv.st, src: 'fogar' }; await step(500);
  assert.deepEqual(await p, { ok: 1 });
});

test('withScreen con lectura reciente en Fogar TV: inicio no espera a la lectura; si estaba apagada, enciende después', async t => {
  const { tv, tele, step } = setup(t);
  tele.start(); await flush();                    // lectura buena hace nada: on / fogar
  const st = tv.status; let release;
  tv.status = () => new Promise(r => { release = () => { tv.status = st; r(st()); }; });
  const [home] = tele.withScreen([{ t: 'home', run: () => ({ ok: 1 }) }], SCREEN);
  const r = await Promise.race([home.run({ t: 'home' }, /** @type {any} */ ({})), flush().then(() => 'esperando')]);
  assert.deepEqual(r, { ok: 1 }, 'responde con la lectura aún en marcha');
  tv.st = { ...tv.st, power: 'off', src: null };  // la lectura revela que la apagaron con el mando original
  release(); await flush();
  assert.deepEqual(tv.calls, ['pause', 'power:true']);
  tv.st = { ...tv.st, src: 'fogar' }; await step(500);
  assert.equal(tv.calls.length, 2);
});

test('withScreen con lectura reciente en Fogar TV: un vídeo sí espera a la lectura', async t => {
  const { tv, tele } = setup(t);
  tele.start(); await flush();
  const st = tv.status; let release;
  tv.status = () => new Promise(r => { release = () => r(st()); });
  const [yt] = tele.withScreen([{ t: 'youtube', run: () => ({ ok: 1 }) }], SCREEN);
  let done = false; const p = yt.run({ t: 'youtube', op: 'play' }, /** @type {any} */ ({})).then(r => { done = true; return r; });
  await flush();
  assert.equal(done, false);
  release();
  assert.deepEqual(await p, { ok: 1 });
});

test('withScreen en reposo profundo (off y luego sin responder): intenta encender', async t => {
  const { tv, tele, step } = setup(t);
  tv.st = { ...tv.st, power: 'off', src: null };
  tele.start(); await flush();
  tv.st = { ...tv.st, power: null, src: null }; await step(15000);
  const [nav] = tele.withScreen([{ t: 'nav', run: () => ({ ok: 1 }) }], new Set(['nav']));
  const p = nav.run({ t: 'nav' }, /** @type {any} */ ({}));
  await flush();
  assert.deepEqual(tv.calls, ['power:true']);
  tv.st = { ...tv.st, src: 'fogar' }; await step(500);
  assert.deepEqual(await p, { ok: 1 });
});

test('withScreen sin estado previo y sin respuesta: no espera', async t => {
  const { tv, tele } = setup(t);
  tv.st = { ...tv.st, power: null, src: null };
  const [nav] = tele.withScreen([{ t: 'nav', run: () => ({ ok: 1 }) }], new Set(['nav']));
  assert.deepEqual(await nav.run({ t: 'nav' }, /** @type {any} */ ({})), { ok: 1 });
  assert.deepEqual(tv.calls, []);
});

test('tele caída: estado desconocido y la orden da error', async t => {
  const { tv, state, cmd } = setup(t);
  tv.fail = true;
  assert.deepEqual(await cmd('power', { on: true }), { error: 'La tele no responde' });
  assert.deepEqual(state.tv, { power: null, src: null });
});

test('ensureFogar enciende y espera a Fogar TV; el sondeo no repite el salto', async t => {
  const { tv, tele, step } = setup(t);
  tv.st = { ...tv.st, power: 'off', src: null };
  tele.start(); await flush();
  const p = tele.ensureFogar();
  await flush();
  assert.deepEqual(tv.calls, ['power:true']);
  tv.st = { ...tv.st, src: 'fogar' }; await step(500);
  assert.equal(await p, true);
  await step(15000);
  assert.equal(tv.calls.filter(c => c === 'toFogar').length, 0, 'power(true) ya fue a Fogar TV');
});

test('ensureFogar que no llega en 6 s da false y la orden envuelta se hace igual', async t => {
  const { tv, seen, tele, step } = setup(t);
  tv.st = { ...tv.st, power: 'off', src: null }; tv.wakes = false;
  tele.start(); await flush();
  let ran = 0;
  const [nav] = tele.withScreen([{ t: 'nav', run: () => { ran++; return { ok: 1 }; } }], new Set(['nav']));
  const p = nav.run({ t: 'nav' }, /** @type {any} */ ({}));
  for (let i = 0; i < 13; i++) await step(500);
  assert.deepEqual(await p, { ok: 1 });
  assert.equal(ran, 1);
  assert.ok(seen.logs.includes('tele: no llegó a Fogar TV a tiempo'));
});

test('withScreen: nav con la tele en Tele pasa por ensureFogar; vol y lo que no está en la lista, no', async t => {
  const { tv, tele, step } = setup(t);
  tv.st = { ...tv.st, src: 'tv' };
  tele.start(); await flush();
  const order = [];
  const list = tele.withScreen([
    { t: 'nav', run: () => { order.push('nav'); return 1; } },
    { t: 'vol', run: () => { order.push('vol'); return 1; } },
    { t: 'netflix', run: () => { order.push('netflix'); return 1; } },
  ], new Set(['nav', 'netflix:open']));
  await list[1].run({ t: 'vol' }, /** @type {any} */ ({}));
  await list[2].run({ t: 'netflix', op: 'search' }, /** @type {any} */ ({}));
  assert.deepEqual(tv.calls, []);
  const p = list[0].run({ t: 'nav' }, /** @type {any} */ ({}));
  await flush();
  tv.st = { ...tv.st, src: 'fogar' }; await step(500);
  await p;
  assert.deepEqual(tv.calls, ['toFogar']);
  assert.deepEqual(order, ['vol', 'netflix', 'nav']);
});

test('withScreen con SCREEN: youtube search no toca la tele; youtube play pasa por ensureFogar', async t => {
  const { tv, tele, step } = setup(t);
  tv.st = { ...tv.st, src: 'tv' };
  tele.start(); await flush();
  const [yt] = tele.withScreen([{ t: 'youtube', run: () => 1 }], SCREEN);
  await yt.run({ t: 'youtube', op: 'search' }, /** @type {any} */ ({}));
  assert.deepEqual(tv.calls, [], 'buscar no enciende ni saca de Tele');
  const p = yt.run({ t: 'youtube', op: 'play' }, /** @type {any} */ ({}));
  await flush();
  tv.st = { ...tv.st, src: 'fogar' }; await step(500);
  await p;
  assert.deepEqual(tv.calls, ['toFogar']);
});

test('apagada o pasada a Tele desde fuera: el sondeo pausa una vez', async t => {
  const { tv, tele, step } = setup(t);
  tele.start(); await flush();                                  // on / fogar
  tv.st = { ...tv.st, src: 'tv' }; await step(15000);
  assert.deepEqual(tv.calls, ['pause'], 'fogar → tv');
  await step(15000);
  assert.deepEqual(tv.calls, ['pause'], 'sigue en tv: no repite');
  tv.st = { ...tv.st, src: 'fogar' }; await step(15000);
  tv.st = { ...tv.st, power: 'off', src: null }; await step(15000);
  assert.deepEqual(tv.calls, ['pause', 'pause'], 'on → off');
  await step(15000);
  assert.equal(tv.calls.length, 2);
});

test('apagado o paso a Tele propios: una sola pausa, aunque el sondeo lo vea después', async t => {
  const { tv, tele, step, cmd } = setup(t);
  tele.start(); await flush();
  tv.toTv = async () => { tv.calls.push('toTv'); };             // la tele tarda: la lectura de justo después aún es fogar
  await cmd('src', { s: 'tv' });
  tv.st = { ...tv.st, src: 'tv' }; await step(15000);
  assert.deepEqual(tv.calls, ['pause', 'toTv']);
  tv.st = { ...tv.st, src: 'fogar' }; await step(15000);
  await cmd('power', { on: false });
  await step(15000);
  assert.deepEqual(tv.calls, ['pause', 'toTv', 'pause', 'power:false']);
});

test('un apagado propio que falla no se traga un apagado de fuera más tarde', async t => {
  const { tv, tele, step, cmd } = setup(t);
  tele.start(); await flush();
  tv.power = async on => { tv.calls.push('power:' + on); throw new Error('La tele no responde'); };
  await cmd('power', { on: false });
  tv.st = { ...tv.st, power: 'off', src: null }; await step(15000);
  assert.deepEqual(tv.calls, ['pause', 'power:false', 'pause']);
});

test('encendido propio que sale en el lanzador: una vez a Fogar TV', async t => {
  const { tv, tele, step, cmd } = setup(t);
  tv.st = { ...tv.st, power: 'off', src: null };
  tele.start(); await flush();
  tv.power = async on => { tv.calls.push('power:' + on); tv.st = { ...tv.st, power: 'on', src: 'tv' }; };
  await cmd('power', { on: true });
  await step(15000); await step(15000);
  assert.deepEqual(tv.calls, ['power:true', 'toFogar']);
});

test('src con la tele apagada la enciende antes: fogar solo enciende, tv enciende y pasa a Tele', async t => {
  for (const s of ['fogar', 'tv']) {
    await t.test(s, async t2 => {
      const { tv, tele, step, cmd } = setup(t2);
      tv.st = { ...tv.st, power: 'off', src: null };
      tele.start(); await flush();
      tv.power = async (on, to) => { tv.calls.push('power:' + on + (to === 'tv' ? ':tv' : '')); tv.st = { ...tv.st, power: 'on', src: s }; };
      await cmd('src', { s });
      await step(15000); await step(15000);
      assert.deepEqual(tv.calls.filter(c => c !== 'pause'), s === 'fogar' ? ['power:true'] : ['power:true:tv'], 'tv: despertar e Inicio en una sola orden, sin toTv aparte');
    });
  }
});

test('servidor con la tele caída: arranca sin rechazos sueltos y /api/state da tv desconocida', async () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'tvc-adb-'));
  fs.writeFileSync(path.join(bin, 'adb'), '#!/bin/sh\necho "error: device offline" >&2\nexit 1\n', { mode: 0o755 });
  const s = await start({ env: { TV_ADB: '127.0.0.1:9', TV_INPUT: 'x/HW4', PATH: bin + path.delimiter + process.env.PATH } });
  try {
    let st;
    for (let i = 0; i < 50; i++) {
      st = await (await s.api('/api/state')).json();
      if (st.tv) break;
      await new Promise(r => setTimeout(r, 100));
    }
    assert.deepEqual(st.tv, { power: null, src: null });
    const cmd = async body => (await s.api('/api/cmd', s.token, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
    assert.deepEqual(await cmd({ t: 'power', on: true }), { error: 'La tele no responde' });
    assert.deepEqual(await cmd({ t: 'tvkey', k: 'home' }), { error: 'La tele no responde' });
    assert.deepEqual((await (await s.api('/api/state')).json()).tv, { power: null, src: null }, 'sigue en pie tras los fallos');
    assert.doesNotMatch(s.logs(), /unhandled|UnhandledPromiseRejection/i);
  } finally { await s.stop(); fs.rmSync(bin, { recursive: true, force: true }); }
});

test('servidor con la tele: PipeWire al 100 % y sin silencio al arrancar; sin sink lo dice', async () => {
  for (const sink of [true, false]) {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'tvc-adb-'));
    const calls = path.join(bin, 'calls');
    fs.writeFileSync(path.join(bin, 'adb'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'wpctl'), `#!/bin/sh\necho "$@" >> ${calls}\n${sink ? '[ "$1" = get-volume ] && echo "Volume: 1.00"' : ''}\nexit 0\n`, { mode: 0o755 });
    const s = await start({ env: { TV_ADB: '127.0.0.1:9', TV_INPUT: 'x/HW4', PATH: bin + path.delimiter + process.env.PATH } });
    try {
      for (let i = 0; i < 50 && !/get-volume/.test(fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : ''); i++) await new Promise(r => setTimeout(r, 100));
      await new Promise(r => setTimeout(r, 200));
      const got = fs.readFileSync(calls, 'utf8');
      assert.match(got, /set-volume @DEFAULT_AUDIO_SINK@ 1\.00/);
      assert.match(got, /set-mute @DEFAULT_AUDIO_SINK@ 0/);
      if (sink) assert.doesNotMatch(s.logs(), /PipeWire no responde/);
      else assert.match(s.logs(), /tele: PipeWire no responde/);
    } finally { await s.stop(); fs.rmSync(bin, { recursive: true, force: true }); }
  }
});

test('servidor con TV_ADB y sin TV_INPUT: lo dice al arrancar', async () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'tvc-adb-'));
  fs.writeFileSync(path.join(bin, 'adb'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const s = await start({ env: { TV_ADB: '127.0.0.1:9', TV_INPUT: '', PATH: bin + path.delimiter + process.env.PATH } });
  try {
    for (let i = 0; i < 30 && !/TV_INPUT vacío/.test(s.logs()); i++) await new Promise(r => setTimeout(r, 100));
    assert.match(s.logs(), /tele: TV_ADB puesto pero TV_INPUT vacío/);
  } finally { await s.stop(); fs.rmSync(bin, { recursive: true, force: true }); }
});

test('servidor sin TV_ADB: tv es null', async () => {
  const s = await start();
  try { assert.equal((await (await s.api('/api/state')).json()).tv, null); } finally { await s.stop(); }
});

test('channel con la tele apagada: enciende directa en la TDT, marca y no salta a Fogar TV', async t => {
  const { tv, tele, step, cmd } = setup(t);
  tv.st = { ...tv.st, power: 'off', src: null };
  tele.start(); await flush();
  tv.power = async (on, to) => { tv.calls.push('power:' + on + ':' + to); tv.st = { ...tv.st, power: 'on', src: 'tv' }; };
  const r = cmd('channel', { n: 3 });
  await flush();   // que la espera de la TDT esté programada antes de adelantar el reloj
  await step(2000);
  assert.deepEqual(await r, { tv: { power: 'on', src: 'tv' } });
  await step(15000); await step(15000);
  assert.deepEqual(tv.calls.filter(c => c !== 'pause'), ['power:true:tdt', 'digits:3'], 'sin toFogar: el encendido era nuestro');
});

test('channel desde Fogar TV: pausa, abre la TDT, espera y marca el número entero', async t => {
  const { tv, tele, step, cmd } = setup(t);
  tele.start(); await flush();
  const r = cmd('channel', { n: 24 });
  await flush();
  assert.deepEqual(tv.calls, ['pause', 'toTdt'], 'aún no marca: espera a que la TDT esté delante');
  await step(2000);
  await r;
  assert.deepEqual(tv.calls, ['pause', 'toTdt', 'digits:24']);
});

test('channel: número no válido o sin TV_TDT, error y la tele no se toca', async t => {
  const { tv, cmd } = setup(t);
  for (const n of [0, -3, 2.5, 'tres', 10000]) assert.deepEqual(cmd('channel', { n }), { error: 'canal no válido' }, String(n));
  tv.hasTdt = false;
  assert.deepEqual(cmd('channel', { n: 3 }), { error: 'falta la entrada de la TDT (TV_TDT)' });
  assert.deepEqual(tv.calls, []);
});

test('onOff: una vez por encendida → apagada (sondeo y orden propia); con null en medio, una sola', async t => {
  const { tv, tele, step, cmd } = setup(t);
  tele.start(); await flush();
  tv.st = { ...tv.st, power: null, src: null }; await step(15000);
  tv.st = { ...tv.st, power: 'off', src: null }; await step(15000);
  await step(15000);
  assert.equal(tv.offs.length, 1);
  tv.st = { ...tv.st, power: 'on', src: 'fogar' }; await step(15000);
  await cmd('power', { on: false }); await step(15000);
  assert.equal(tv.offs.length, 2);
});

test('onOff que devuelve una promesa rechazada: sin rechazo sin manejar y el sondeo sigue', async t => {
  const { tv, tele, step } = setup(t, { onOff: () => Promise.reject(new Error('cdp caído')) });
  const un = []; const h = e => un.push(e); process.on('unhandledRejection', h); t.after(() => process.off('unhandledRejection', h));
  tele.start(); await flush();
  tv.st = { ...tv.st, power: 'off', src: null }; await step(15000);
  await new Promise(r => setImmediate(r));
  assert.deepEqual(un, []);
  tv.st = { ...tv.st, power: 'on', src: 'fogar' }; await step(15000);
  assert.equal(tv.st.power, 'on');
});

test('fresh (antes de decidir un aviso): lee si la última lectura no es reciente; si falla, se queda lo último que se sabe', async t => {
  const { tv, state, tele, step } = setup(t);
  tele.start(); await step(0);
  assert.deepEqual(state.tv, { power: 'on', src: 'fogar' });
  let reads = 0; const status = tv.status; tv.status = async () => { reads++; return status(); };
  await tele.fresh();
  assert.equal(reads, 0, 'la lectura es reciente: no vuelve a leer');
  await step(5000);
  tv.st = { ...tv.st, src: 'tv' };
  await tele.fresh();
  assert.equal(reads, 1);
  assert.deepEqual(state.tv, { power: 'on', src: 'tv' }, 'lo de ahora');
  await step(5000);
  tv.fail = true;
  await tele.fresh();
  assert.deepEqual(state.tv, { power: 'on', src: 'tv' }, 'si falla, lo último que se sabe');
});

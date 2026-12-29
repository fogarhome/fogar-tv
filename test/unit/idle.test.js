'use strict';
// Reposo (remote/idle.js): el ajuste de la capa del agente (glass), saneados y guardados, y el contexto
// que server.js pasa a la conversación de la tele (idle.agentContext()).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..', 'remote');
const createIdle = require(path.join(ROOT, 'idle'));
const { agentContextOf } = createIdle;

/** Reposo sin tele ni red: timers simulados (tiene setInterval propios), sin ubicación (no pide el tiempo). */
function make(t, { url = 'about:blank', file = null, ...deps } = {}) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (file) fs.writeFileSync(path.join(dir, 'idle.json'), JSON.stringify(file));
  const state = { url };
  const idle = createIdle({
    PUB: path.join(ROOT, 'public'), SELF: 'http://127.0.0.1:8787', file: path.join(dir, 'idle.json'),
    cdp: { call: async () => ({}), session: null }, nav: async u => { state.url = u; }, state, stageKind: () => null,
    fetch: /** @type {any} */ (async () => { throw new Error('sin red en las pruebas'); }), ...deps,
  });
  return { idle, state, file: path.join(dir, 'idle.json') };
}

test('glass: por defecto auto; se guarda saneado (lo desconocido vuelve al de por defecto, como el resto)', t => {
  const { idle, file } = make(t);
  assert.equal(idle.run({ op: 'get' }).cfg.glass, 'auto');
  idle.run({ op: 'set', cfg: { glass: 'B' } });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).glass, 'B', 'guardado');
  assert.equal(idle.run({ op: 'set', cfg: { glass: 'x' } }).cfg.glass, 'auto');
  for (const g of ['auto', 'A', 'B', 'C']) assert.equal(idle.run({ op: 'set', cfg: { glass: g } }).cfg.glass, g);
});

test('un idle.json viejo con agentDesign: se descarta al cargar y no vuelve a guardarse', t => {
  const { idle, file } = make(t, { file: { agentDesign: 'v2', glass: 'C' } });
  const cfg = idle.run({ op: 'get' }).cfg;
  assert.equal(cfg.glass, 'C');
  assert.ok(!('agentDesign' in cfg));
  idle.run({ op: 'set', cfg: { agentDesign: 'v1', calm: true } });
  assert.ok(!('agentDesign' in JSON.parse(fs.readFileSync(file, 'utf8'))));
});

test('agentContext(): noche, calma, cristal; fuera del reposo sin colores', t => {
  const { idle } = make(t);
  idle.run({ op: 'set', cfg: { calm: true, glass: 'C', mode: 'night' } });
  assert.deepEqual(idle.agentContext(), { night: true, calm: true, glass: 'C', colors: null, idle: false, music: false });
  idle.run({ op: 'set', cfg: { mode: 'day', calm: false } });
  const a = idle.agentContext();
  assert.equal(a.night, false);
  assert.equal(a.calm, false);
});

test('agentContext() en el reposo con música: idle, music y los dos colores de la carátula, legibles y en hex', t => {
  const { idle, state } = make(t);
  state.url = idle.URL_IDLE;
  idle.setMusic({ track: { name: 'So What' }, artist: 'Miles Davis', playing: true, colors: { hsl: [[200, 0.1, 0.1], [30.4, 0.95, 0.9], [0, 0, 0]] } });
  // hsl(200 35% 55%) y hsl(30.4 85% 75%): saturación y luz acotadas, en hex (lo que admite tv-agent.js)
  assert.deepEqual(idle.agentContext().colors, ['#649ab4', '#f5c089']);
  assert.equal(idle.agentContext().idle, true);
  assert.equal(idle.agentContext().music, true);
  state.url = 'https://example.com/';
  assert.equal(idle.agentContext().colors, null, 'fuera del reposo la música no se consulta: sin colores');
});

test('agentContextOf: colores rotos o de menos → null', () => {
  const cfg = { glass: 'auto', calm: false };
  for (const colors of [null, [[1, 2, 3]], [[1, 2], [3, 4]], [['a', 1, 1], [1, 1, 1]], 'x']) {
    assert.equal(agentContextOf({ cfg, profile: 'day', idle: true, music: { colors } }).colors, null, JSON.stringify(colors));
  }
  assert.equal(agentContextOf({ cfg, profile: 'day', idle: true, music: null }).music, false);
});

// ───────── «Seguir viendo» configurable (suggest)
const NFX = [{ id: 1, title: 'Suits', pos: 100, dur: 2400 }, { id: 2, title: 'Dark', pos: 0, dur: 3000 }];
const SONG = { track: { name: 'So What' }, artist: 'Miles Davis', album: { name: 'Kind of Blue', image: { l: 'https://i.scdn.co/a' } }, playing: true, progress: 1, duration: 9, at: 0, context: { type: 'playlist', name: 'Jazz' } };
const ids = cfg => cfg.suggest.sources.map(x => x.id + (x.on ? '+' : '-')).join(' ');

test('suggest: por defecto apagado con Netflix, Spotify y YouTube; se sanea (desconocidas fuera, sin repetir, las que faltan al final) y sin max/look/mode', t => {
  const { idle } = make(t, { file: { suggest: { on: true, max: 3, look: 'destacado', mode: 'fijo' } } });
  const c0 = idle.run({ op: 'get' }).cfg;
  assert.deepEqual(Object.keys(c0.suggest).sort(), ['on', 'sources'], 'lo de fijo de un idle.json de antes, fuera');
  const c = idle.run({ op: 'set', cfg: { suggest: { on: true, sources: [{ id: 'youtube', on: true }, { id: 'hbo', on: true }, { id: 'netflix', on: false }, { id: 'youtube', on: false }] } } }).cfg;
  assert.equal(ids(c), 'youtube+ netflix- spotify+', 'YouTube guarda su sitio; Spotify, que faltaba, al final (sigue a music)');
  assert.equal(c.netflix, 'off', 'espejo: Netflix apagada');
});

test('suggest: por defecto apagado, con Netflix y Spotify encendidas', t => {
  const c = make(t).idle.run({ op: 'get' }).cfg;
  assert.deepEqual([c.suggest.on, ids(c)], [false, 'netflix+ spotify+ youtube-']);
});

test('suggest: Spotify es music (un solo interruptor) y netflix es el espejo para los mandos de antes, en los dos sentidos', t => {
  const { idle, file } = make(t);
  let c = idle.run({ op: 'set', cfg: { music: false } }).cfg;
  assert.equal(ids(c), 'netflix+ spotify- youtube-');
  c = idle.run({ op: 'set', cfg: { suggest: { ...c.suggest, on: true } } }).cfg;
  assert.equal(c.netflix, 'on');
  // un mando viejo apaga «Seguir viendo de Netflix» mandando la config entera (con el suggest que recibió)
  c = idle.run({ op: 'set', cfg: { ...c, netflix: 'off' } }).cfg;
  assert.deepEqual([c.suggest.on, ids(c), c.netflix], [true, 'netflix- spotify- youtube-', 'off']);
  // y lo enciende: enciende Netflix y, si hacía falta, el apartado
  c = idle.run({ op: 'set', cfg: { suggest: { ...c.suggest, on: false } } }).cfg;
  c = idle.run({ op: 'set', cfg: { ...c, netflix: 'on' } }).cfg;
  assert.deepEqual([c.suggest.on, ids(c)], [true, 'netflix+ spotify- youtube-']);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).suggest.on, true, 'guardado');
});

test('suggest: un idle.json de antes con netflix: on se lee como el apartado encendido con Netflix', t => {
  const { idle } = make(t, { file: { netflix: 'on', music: true } });
  const c = idle.run({ op: 'get' }).cfg;
  assert.deepEqual([c.suggest.on, ids(c), c.netflix], [true, 'netflix+ spotify+ youtube-', 'on']);
});

test('seguir viendo: una tarjeta, la fuente más reciente de las últimas 3 h; si no, nada; noche nada; sonando, Spotify', t => {
  let T = 1e12, recent = { at: T - 40 * 60e3, items: [NFX[0]] };
  const { idle } = make(t, { nfxRecent: () => recent, now: () => T });
  idle.run({ op: 'set', cfg: { mode: 'day', suggest: { on: true } } });
  let s = idle.suggest();
  assert.deepEqual([s.look, s.blocks.length, s.blocks[0].src, s.blocks[0].ago], ['discreto', 1, 'netflix', T - 40 * 60e3]);
  idle.setMusic(SONG); idle.setMusic(null);              // Spotify sonó después: gana Spotify (resume)
  idle.suggest(); T += 5 * 60e3 + 1;                     // Spotify quiere entrar: espera la histéresis de hold()
  s = idle.suggest(); assert.deepEqual([s.blocks.length, s.blocks[0].src, s.blocks[0].state], [1, 'spotify', 'resume']);
  T += 3 * 3600e3 + 1;
  assert.equal(idle.suggest(), null, 'pasadas las 3 h: lo esencial');
  idle.setMusic(SONG); assert.equal(idle.suggest().blocks[0].state, 'playing', 'sonando: siempre');
  recent = { at: T, items: [] }; idle.setMusic(null);
  idle.suggest(); T += 5 * 60e3 + 1;
  assert.equal(idle.suggest().blocks[0].src, 'spotify', 'Netflix sin título que case: no sale');
  idle.run({ op: 'set', cfg: { mode: 'night' } }); assert.equal(idle.suggest(), null);
});

test('fresh: al apagar va al reposo; ya en el reposo o con fresh false, nada', async t => {
  const { idle, state } = make(t, { url: 'https://www.netflix.com/watch/1' });
  assert.equal(idle.run({ op: 'get' }).cfg.fresh, true);
  await idle.fresh(); assert.ok(idle.isIdle(state.url));
  state.url = 'https://example.com';
  idle.run({ op: 'set', cfg: { fresh: false } });
  await idle.fresh(); assert.equal(state.url, 'https://example.com');
  assert.equal(idle.run({ op: 'set', cfg: { fresh: 'x', usage: 0 } }).cfg.usage, false);
});

test('fresh: un segundo fresh() ya en el reposo no navega; si nav falla, resuelve sin lanzar', async t => {
  let n = 0, fail = true, st;
  const { idle, state } = make(t, { url: 'https://example.com', nav: async u => { n++; if (fail) throw new Error('cdp caído'); st.url = u; } });
  st = state;
  await idle.fresh(); assert.equal(n, 1, 'nav falla y fresh resuelve');
  fail = false;
  await idle.fresh(); await idle.fresh(); assert.equal(n, 2, 'tras ir al reposo, el segundo no navega');
});

test('seguir viendo: un Spotify en pausa que se sondea al abrir el reposo no tapa a Netflix (cuenta cuándo sonó, no cuándo se vio)', t => {
  let T = 1e12, recent = null;
  const { idle } = make(t, { nfxRecent: () => recent, now: () => T });
  idle.run({ op: 'set', cfg: { mode: 'day', suggest: { on: true } } });
  idle.setMusic(SONG); idle.setMusic({ ...SONG, playing: false });   // sonó y se pausó en T0
  T += 2 * 3600e3; recent = { at: T - 60e3, items: [NFX[0]] };       // Netflix dejado hace 1 min
  idle.setMusic({ ...SONG, playing: false });                         // sondeo al abrir el reposo: pausado
  const s = idle.suggest();
  assert.deepEqual(s.blocks.map(b => b.src), ['netflix']);
  T += 2 * 3600e3; recent = null;                                     // sin Netflix; Spotify sonó hace 4 h: fuera
  idle.setMusic({ ...SONG, playing: false });
  assert.equal(idle.suggest(), null, 'la ventana de 3 h se cuenta desde que sonó');
});

test('seguir viendo: Spotify que empieza a sonar tapa a la tarjeta de Netflix al momento, sin esperar la histéresis', t => {
  let T = 1e12;
  const { idle } = make(t, { nfxRecent: () => ({ at: T - 10 * 60e3, items: [NFX[0]] }), now: () => T });
  idle.run({ op: 'set', cfg: { mode: 'day', suggest: { on: true } } });
  assert.equal(idle.suggest().blocks[0].src, 'netflix');
  idle.setMusic(SONG); T += 60e3;
  const b = idle.suggest().blocks[0];
  assert.deepEqual([b.src, b.state], ['spotify', 'playing']);
});

test('privacidad: oculta la tarjeta y lo que suena salvo lo que se deje ver; al activarla, hasta las 6:00 de la tele', t => {
  let T = Date.UTC(2026, 10, 6, 21, 30);                               // 21:30 UTC (tz por defecto: UTC)
  const { idle, file } = make(t, { nfxRecent: () => ({ at: T - 10 * 60e3, items: [NFX[0]] }), now: () => T });
  idle.run({ op: 'set', cfg: { mode: 'day', suggest: { on: true } } });
  assert.equal(idle.suggest().blocks[0].src, 'netflix');
  const c = idle.run({ op: 'set', cfg: { privacy: { on: true, show: ['spotify', 'hbo'] } } }).cfg;
  assert.deepEqual([c.privacy.on, c.privacy.until, c.privacy.show], [true, Date.UTC(2026, 10, 7, 6, 0), ['spotify']]);
  assert.equal(idle.suggest(), null, 'Netflix oculta');
  idle.setMusic(SONG);
  assert.equal(idle.suggest().blocks[0].src, 'spotify', 'Spotify se deja ver');
  idle.run({ op: 'set', cfg: { privacy: { on: true, show: [] } } });
  assert.equal(idle.suggest(), null, 'todo oculto');
  assert.equal(JSON.parse(idle.payload()).music, null, 'tampoco «suena ahora»');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).privacy.until, Date.UTC(2026, 10, 7, 6, 0), 'cambiar show no la alarga');
  T = Date.UTC(2026, 10, 7, 6, 0);
  assert.equal(idle.suggest().blocks[0].src, 'spotify', 'a las 6:00 se quita sola');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).privacy.on, false, 'y se guarda');
  assert.equal(idle.run({ op: 'set', cfg: { privacy: { on: false, until: T + 1e6 } } }).cfg.privacy.until, null);
});

test('privacidad: activada de madrugada, se quita a las 6:00 de ese día; un until futuro (MCP) se respeta', t => {
  const T = Date.UTC(2026, 10, 7, 2, 0);
  const { idle } = make(t, { now: () => T });
  assert.equal(idle.run({ op: 'set', cfg: { privacy: { on: true } } }).cfg.privacy.until, Date.UTC(2026, 10, 7, 6, 0));
  idle.run({ op: 'set', cfg: { privacy: { on: false } } });
  assert.equal(idle.run({ op: 'set', cfg: { privacy: { on: true, until: T + 3600e3 } } }).cfg.privacy.until, T + 3600e3);
});

test('focus (A2): fuera del reposo no hace nada; con el foco apagado OK no actúa; k desconocida es error', async t => {
  const calls = [];
  const { idle, state } = make(t, { onFocusOk: (src, b) => { calls.push([src, b]); return { ok: 1 }; } });
  assert.ok(idle.run({ op: 'focus', k: 'x' }).error);
  assert.deepEqual(idle.run({ op: 'focus', k: 'ok' }), { ok: 1, idle: false });
  state.url = idle.URL_IDLE;
  assert.deepEqual(await idle.run({ op: 'focus', k: 'ok' }), { ok: 1, focused: null }, 'el primer gesto solo enciende el foco');
  idle.setFocused('netflix');
  assert.deepEqual(await idle.run({ op: 'focus', k: 'ok' }), { ok: 1, focused: null }, 'sin tarjeta de Netflix no se abre nada');
  assert.equal(calls.length, 0);
  idle.setFocused('evil'); assert.equal(idle.focused(), null, 'la página solo puede decir netflix, spotify o nada');
});

test('focus (A2): OK con el foco en Netflix abre la tarjeta que se ve; en «ahora suena», pausa/reanuda', async t => {
  const calls = [];
  const item = { id: 81234567, title: 'Dark', pos: 600, dur: 3000 };
  const { idle, state } = make(t, { file: { suggest: { on: true } }, nfxRecent: () => ({ at: Date.now(), items: [item] }),
    onFocusOk: (src, b) => { calls.push([src, b && b.items ? b.items[0].id : b]); return { ok: 1 }; } });
  state.url = idle.URL_IDLE;
  idle.setFocused('netflix');
  const r = await idle.run({ op: 'focus', k: 'ok' });
  assert.equal(r.go, 'netflix');
  assert.deepEqual(calls, [['netflix', 81234567]]);
  idle.setMusic({ track: { name: 'So What' }, artist: 'Miles Davis', playing: true });
  idle.setFocused('spotify');
  assert.equal((await idle.run({ op: 'focus', k: 'ok' })).go, 'spotify');
  assert.equal(calls[1][0], 'spotify');
});

test('focus (A2), permisos: OK sobre Netflix no para invitados ni sin web; sobre Spotify, no con la música apagada', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const feature = require(path.join(ROOT, 'src', 'features', 'idle'))({
    PUB: path.join(ROOT, 'public'), SELF: 'http://127.0.0.1:8787', file: path.join(dir, 'idle.json'),
    cdp: { call: async () => ({}), session: null }, nav: async () => {}, state: { url: '' }, stageKind: () => null,
    fetch: /** @type {any} */ (async () => { throw new Error('sin red'); }),
  });
  const perm = feature.commands.find(c => c.t === 'idle').perm;
  const P = { web: true, music: 'play' }, ok = { op: 'focus', k: 'ok' };
  feature.setFocused('netflix');
  assert.equal(perm(ok, P, { dev: { role: 'member' } }), null);
  assert.match(perm(ok, P, { dev: { role: 'guest' } }), /privado/);
  assert.match(perm(ok, { ...P, web: false }, {}), /webs/);
  assert.equal(perm({ op: 'focus', k: 'left' }, P, { dev: { role: 'guest' } }), null, 'mover el foco sí');
  feature.setFocused('spotify');
  assert.equal(perm(ok, P, { dev: { role: 'guest' } }), null);
  assert.match(perm(ok, { ...P, music: 'off' }, {}), /música/);
  assert.match(perm({ op: 'set' }, P, {}), /administrador/);
});

test('recientes (A3): lista sin url, abre y quita por clave; arriba abre la capa o quita la tarjeta con foco; visitas y usage', async t => {
  const NF = { key: 'netflix:dark', src: 'netflix', title: 'Dark', url: 'https://www.netflix.com/watch/81234567', at: 2 };
  const WEB = { key: 'web:https://example.com/', src: 'web', title: '', url: 'https://www.example.com/', at: 1 };
  let list = [NF, WEB]; const opened = [], forgot = [];
  const { idle, state } = make(t, { recents: () => list, onRecent: r => { opened.push(r.key); return { ok: 1 }; },
    forget: k => { forgot.push(k); list = list.filter(r => r.key !== k); } });
  assert.deepEqual(idle.run({ op: 'recents' }).items, [
    { key: 'netflix:dark', src: 'netflix', title: 'Dark', sub: '', at: 2 },
    { key: 'web:https://example.com/', src: 'web', title: 'example.com', sub: 'example.com', at: 1 },
  ], 'sin url; la web sin título enseña su dominio');
  assert.equal((await idle.run({ op: 'recent', key: 'netflix:dark' })).src, 'netflix');
  assert.deepEqual(opened, ['netflix:dark']);
  assert.ok((await idle.run({ op: 'recent', key: 'nada' })).error);
  state.url = idle.URL_IDLE;
  assert.deepEqual(await idle.run({ op: 'focus', k: 'up' }), { ok: 1, recents: true }, 'arriba sin tarjeta: abre Recientes');
  idle.setFocused('r:web:https://example.com/');
  assert.equal(idle.focused(), 'r:web:https://example.com/');
  assert.equal((await idle.run({ op: 'focus', k: 'up' })).forgot, 'web:https://example.com/', 'arriba sobre la tarjeta: la quita');
  assert.deepEqual(forgot, ['web:https://example.com/']);
  assert.equal(idle.focused(), null);
  idle.setFocused('r:netflix:dark');
  await idle.run({ op: 'focus', k: 'ok' });
  assert.deepEqual(opened, ['netflix:dark', 'netflix:dark'], 'OK sobre la tarjeta la abre');
  idle.setFocused('r:nada'); assert.equal(idle.focused(), null, 'solo claves que están en Recientes');
  idle.run({ op: 'set', cfg: { privacy: { on: true, show: ['spotify'] } } });
  assert.deepEqual(idle.run({ op: 'recents' }).items, [], 'visitas: tapa Netflix y webs');
  idle.run({ op: 'set', cfg: { privacy: { on: true, show: ['netflix'] } } });
  assert.equal(idle.run({ op: 'recents' }).items.length, 1, 'salvo lo que deje ver');
  idle.run({ op: 'set', cfg: { privacy: { on: false }, usage: false } });
  assert.deepEqual(idle.run({ op: 'recents' }).items, [], 'sin registro de uso no hay Recientes');
});

test('recientes (A3), permisos: invitados no; abrir pide web o música según la fuente', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const feature = require(path.join(ROOT, 'src', 'features', 'idle'))({
    PUB: path.join(ROOT, 'public'), SELF: 'http://127.0.0.1:8787', file: path.join(dir, 'idle.json'),
    cdp: { call: async () => ({}), session: null }, nav: async () => {}, state: { url: '' }, stageKind: () => null,
    fetch: /** @type {any} */ (async () => { throw new Error('sin red'); }),
    recents: () => [{ key: 'spotify:spotify:album:0U28P0QVB1QRxpqp5IHOlH', src: 'spotify', title: 'X', url: 'spotify:album:0U28P0QVB1QRxpqp5IHOlH', at: 1 }],
  });
  const perm = feature.commands.find(c => c.t === 'idle').perm;
  const P = { web: true, music: 'play' }, guest = { dev: { role: 'guest' } };
  for (const m of [{ op: 'recents' }, { op: 'forget', key: 'web:x' }, { op: 'focus', k: 'up' }]) assert.match(perm(m, P, guest), /privado/);
  assert.equal(perm({ op: 'recents' }, P, {}), null);
  assert.match(perm({ op: 'recent', key: 'web:https://a/' }, { ...P, web: false }, {}), /webs/);
  assert.match(perm({ op: 'recent', key: 'netflix:dark' }, { ...P, web: false }, {}), /webs/);
  assert.match(perm({ op: 'recent', key: 'spotify:spotify:album:x' }, { ...P, music: 'off' }, {}), /música/);
  assert.match(perm({ op: 'recent', key: 'spotify:spotify:album:x' }, { ...P, music: 'queue' }, {}), /cola/, 'solo encolar: no pone un álbum');
  feature.setFocused('r:spotify:spotify:album:0U28P0QVB1QRxpqp5IHOlH');
  assert.match(perm({ op: 'focus', k: 'ok' }, { ...P, music: 'off' }, {}), /música/);
  assert.match(perm({ op: 'focus', k: 'ok' }, P, guest), /privado/);
  assert.match(perm({ op: 'focus', k: 'ok' }, { ...P, music: 'queue' }, {}), /cola/);
});

// ───────── avisos sin ver: el indicador del reposo (solo un booleano; el texto de un aviso nunca sale por aquí)
test('el ambiente lleva unseen y cambia cuando cambia missed (y avisa a los mandos)', t => {
  let n = 0, avisos = 0;
  const { idle, state } = make(t, { unseen: () => n > 0, onAmbient: () => { avisos++; } });
  state.url = idle.URL_IDLE;
  assert.equal(idle.ambient().unseen, false);
  n = 1;
  assert.equal(idle.ambient().unseen, true, 'se lee al pedirlo, no al crear el reposo');
  const antes = avisos;
  idle.refresh();
  assert.equal(avisos, antes + 1, 'un cambio de missed avisa del ambiente');
  idle.refresh();
  assert.equal(avisos, antes + 1, 'sin cambios no vuelve a avisar');
  n = 0; idle.refresh();
  assert.equal(avisos, antes + 2);
  assert.equal(idle.ambient().unseen, false);
});

test('sin unseen en las dependencias el ambiente de siempre no cambia de forma', () => {
  assert.deepEqual(createIdle.ambientOf({ idle: true, profile: 'day', music: null }), { profile: 'day', music: null });
  assert.deepEqual(createIdle.ambientOf({ idle: true, profile: 'day', music: null, unseen: true }), { profile: 'day', music: null, unseen: true });
  assert.equal(createIdle.ambientOf({ idle: false, profile: 'day', music: null, unseen: true }), null);
});

test('la pantalla del reposo recibe unseen por /idle-ws, solo el booleano, y se refresca al cambiar missed', async t => {
  const http = require('node:http');
  const { WebSocket } = require(path.join(ROOT, 'node_modules', 'ws'));
  let n = 0;
  const { idle } = make(t, { unseen: () => n > 0 });
  const srv = http.createServer().on('upgrade', (req, socket, head) => idle.upgrade(req, socket, head)).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const ws = new WebSocket(`ws://127.0.0.1:${srv.address().port}/idle-ws`);
  t.after(() => { ws.close(); srv.close(); });
  const got = [];
  ws.on('message', b => got.push(JSON.parse(String(b))));
  await new Promise(r => ws.once('open', r));
  await new Promise(r => setImmediate(r));
  assert.equal(got[0].unseen, false);
  n = 2;
  idle.refresh();
  t.mock.timers.tick(50);                                  // el empuje espera 40 ms
  await new Promise(r => setTimeout.original ? r() : setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(got.at(-1).unseen, true, 'refresh empuja la pantalla sin esperar al siguiente sondeo');
  assert.equal(typeof got.at(-1).unseen, 'boolean');
  assert.equal(JSON.stringify(got.at(-1)).includes('"text"'), false);
});

// ───────── la pantalla del reposo (idle.html, idle-app.js, idle.css): el icono de avisos sin ver
const PUB_IDLE = path.join(ROOT, 'public');
const idleHtml = fs.readFileSync(path.join(PUB_IDLE, 'idle.html'), 'utf8');
const idleCss = fs.readFileSync(path.join(PUB_IDLE, 'idle.css'), 'utf8');
const idleApp = fs.readFileSync(path.join(PUB_IDLE, 'idle-app.js'), 'utf8');

test('idle-app pinta el icono solo con unseen', () => {
  const m = idleApp.match(/\/\/ @unseen:inicio\n([\s\S]*?)\/\/ @unseen:fin/);
  assert.ok(m, 'idle-app.js: la función entre // @unseen:inicio y // @unseen:fin');
  const paintUnseen = new Function(m[1] + '\nreturn paintUnseen;')();
  const icon = { hidden: true };
  paintUnseen(icon, true); assert.equal(icon.hidden, false);
  paintUnseen(icon, false); assert.equal(icon.hidden, true);
  // de partida oculto y solo con el booleano estricto (nunca un texto ni un número)
  assert.match(idleHtml, /<svg id="unseen"[^>]*\shidden[\s>]/);
  assert.match(idleApp, /paintUnseen\(\$\('unseen'\), D\.unseen === true\)/);
});

test('el icono no lleva texto ni número y tiene aria-label para lectores de pantalla', () => {
  const svg = idleHtml.match(/<svg id="unseen"[\s\S]*?<\/svg>/)[0];
  assert.match(svg, /role="img"/);
  assert.match(svg, /aria-label="[^"]{8,}"/);
  const inner = svg.replace(/<svg[^>]*>/, '').replace('</svg>', '');
  assert.equal(inner.replace(/<[^>]*>/g, '').trim(), '', 'ni texto dentro del icono');
  assert.doesNotMatch(inner, /<text|<tspan|<title/);
  // el JS tampoco le pone nada escrito: solo su atributo hidden
  assert.doesNotMatch(idleApp, /unseen['")\]]*\)?\.(textContent|innerHTML|innerText)/);
});

test('con movimiento reducido (o calma) el icono no anima', () => {
  const reduce = idleCss.match(/@media \(prefers-reduced-motion:reduce\)\{\.unseen \.ud\{([^}]*)\}\}/);
  assert.ok(reduce, 'prefers-reduced-motion para .unseen en idle.css');
  assert.match(reduce[1], /animation:none/);
  assert.match(idleCss, /\.calm \.unseen \.ud\{animation:none/);
  // y solo anima la opacidad (nada de transform ni de brillos que muevan la imagen)
  const kf = idleCss.match(/@keyframes unseenBreath\{([\s\S]*?)\}\}?\n/)[0];
  assert.doesNotMatch(kf, /transform|filter|scale/);
});

// ───────── temporizadores del gateway (setTimers): aparte de las actividades del agente
test('setTimers: van delante, y ni clear, ni end, ni el tope de 12 del agente los quitan', t => {
  const { idle } = make(t);
  const acts = () => JSON.parse(idle.payload()).acts;
  const end = Date.now() + 60_000;
  idle.setTimers([{ id: 'a1', title: 'Pasta', endsAt: end, duration: 600_000, updated: 1, done: false }]);
  for (let i = 0; i < 14; i++) idle.activity({ op: 'set', id: 'x' + i, title: 'n' + i });
  assert.equal(acts().length, 13);
  assert.deepEqual([acts()[0].id, acts()[0].title, acts()[0].endsAt, acts()[0].kind], ['gw:a1', 'Pasta', end, 'timer']);
  assert.ok(!idle.activity({ op: 'list' }).acts.some(a => a.title === 'Pasta'), 'el agente no los ve: puede ser texto de alguien');
  assert.ok(idle.activity({ op: 'end', id: 'gw:a1' }).error);
  idle.activity({ op: 'clear' });
  assert.deepEqual(acts().map(a => a.id), ['gw:a1']);
  t.mock.timers.tick(120_000);
  assert.equal(acts()[0].done, false, 'a cero no se da por acabado solo');
  idle.setTimers([{ id: 'a1', title: 'Pasta', endsAt: end, duration: 600_000, updated: 2, done: true }]);
  assert.deepEqual([acts()[0].done, acts()[0].subtitle], [true, '¡Tiempo!']);
  idle.setTimers([]);
  assert.deepEqual(acts(), []);
});

test('deriva en calma: saltos de 1 px físico en línea recta, como mucho uno por segundo, y llega al destino', () => {
  const m = idleApp.match(/\/\/ @drift:inicio\n([\s\S]*?)\/\/ @drift:fin/);
  assert.ok(m, 'idle-app.js: las funciones entre // @drift:inicio y // @drift:fin');
  const { driftPlan, driftAt } = new Function(m[1] + '\nreturn { driftPlan, driftAt };')();
  const px = 1 / 1.5;                                       // la tele: DPR 1,5
  const from = [0, 0], to = [21, -8];                      // ±32 px de 1920 a 1280 de ancho: hasta ~21 px CSS
  const p = driftPlan(from, to, 150e3, px);
  assert.equal(p.n, 32, '21 px CSS son 31,5 px físicos: 32 saltos');
  assert.ok(p.wait >= 1000 && Math.abs(p.wait * p.n - 150e3) < 1, 'reparte los 150 s, nunca más de uno por segundo');
  let prev = from;
  for (let k = 1; k <= p.n; k++) {
    const q = driftAt(from, to, k, p.n, px);
    for (const i of [0, 1]) {
      assert.ok(Math.abs(q[i] - prev[i]) <= px + 1e-9, `salto ${k}: como mucho 1 px físico por eje`);
      assert.ok(Math.abs(q[i] / px - Math.round(q[i] / px)) < 1e-9 || k === p.n, `salto ${k}: en la rejilla física`);
    }
    prev = q;
  }
  assert.deepEqual(prev, to, 'acaba en el destino');
  assert.equal(driftPlan(to, to, 150e3, px).n, 0, 'ya está: nada que mover');
  assert.equal(driftPlan([0, 0], [2, 0], 150e3, 1).wait, 75e3, 'distancias cortas: saltos más espaciados');
  assert.equal(driftPlan([0, 0], [32, 0], 5000, 1).wait, 1000, 'con poco tiempo, uno por segundo como mucho (llega más tarde)');
  // solo en calma: la transición de 150 s sigue fuera de ella
  assert.match(idleCss, /#dx\{position:fixed;inset:0;transition:transform 150s ease-in-out\}/);
  assert.match(idleCss, /\.calm #dx\{transition:none\}/);
  assert.match(idleApp, /if \(!B\.classList\.contains\('calm'\)\) \{ \$\('dx'\)\.style\.transform = driftCss\(dTo\); return; \}/);
});

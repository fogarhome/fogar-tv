'use strict';
// Herramientas que la tele ofrece al agente por el gateway (#480): el catálogo (PUT /tools/catalog) y el despacho de un
// `tool_call` en proceso, con su respuesta (POST /tools/calls/{id}). Órdenes de mentira: nada toca la tele.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { createGatewayTools } = require(path.join(__dirname, '..', '..', 'remote', 'src', 'gateway', 'tools'));
const createControl = require(path.join(__dirname, '..', '..', 'remote', 'src', 'features', 'control'));

// la normalización de verdad de tv_open (control.normUrl), con la tele en 127.0.0.1:8787 y el mando en tele.example.org
const SELF = 'http://127.0.0.1:8787', PUBLIC = 'https://tele.example.org';
const { normUrl } = createControl({ cdp: { call() {} }, state: {}, broadcast() {}, key() {}, audio: /** @type {any} */ ({}),
  cfg: { HOME_URL: SELF + '/idle.html', SELF }, leaveStage() {} });

// los 27 nombres de la familia `tv` del plugin Fogar (fogar-openclaw, src/families.ts)
const TV = ['tv_state', 'tv_open', 'tv_open_app', 'tv_netflix', 'tv_youtube', 'tv_nav', 'tv_media', 'tv_volume', 'tv_power', 'tv_source',
  'tv_channel', 'tv_spotify', 'tv_key', 'tv_type', 'tv_links', 'tv_click_text', 'tv_click_at', 'tv_screenshot', 'tv_present', 'tv_show_html',
  'tv_update', 'tv_close', 'tv_toast', 'tv_activity', 'tv_idle', 'tv_admin_link', 'tv_events'];
// límites del gateway (fogar-gateway, services/tools/catalog.py)
const MAX_TOOLS = 64, MAX_DESCRIPTION_BYTES = 2048, MAX_SCHEMA_BYTES = 16 * 1024, MAX_PROFILES = 32;
const bytes = v => Buffer.byteLength(typeof v === 'string' ? v : JSON.stringify(v), 'utf8');

// DNS de mentira: los nombres de `HOME_DNS` resuelven a la red de casa, el resto a una IP pública; `nx.example` no existe
const HOME_DNS = { '192-168-1-1.nip.io': [{ address: '192.168.1.1', family: 4 }],
  'mixto.example.com': [{ address: '93.184.216.34', family: 4 }, { address: 'fd00::1', family: 6 }] };
const fakeLookup = async host => {
  if (host === 'nx.example') throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  return HOME_DNS[host] || [{ address: '93.184.216.34', family: 4 }];
};
const ADMIN = { kind: 'person', user_id: 'u1', profile: null, role: 'admin' };

function rig({ cmd, profiles = () => [{ id: 'netflix:gc', label: 'Netflix · Carmen' }], state = { title: 'x' } } = {}) {
  const sent = [], posted = [], logs = [], who = [];
  const io = {
    cmd: async (m, w) => { who.push(w); return cmd ? cmd(m, w) : (sent.push(m), { ok: 1 }); },
    state: async () => ({ ...state }), events: async since => ({ since }),
  };
  const log = { info: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')) };
  const tools = createGatewayTools({ io, profiles, log, normUrl, self: [SELF, PUBLIC], lookup: fakeLookup });
  const post = async (id, body) => { posted.push([id, body]); return 204; };
  const call = (tool, args, audience = { kind: 'household' }) => tools.dispatch({ type: 'tool_call', callId: 'c1', tool, args, audience }, post);
  return { tools, sent, posted, logs, who, call, last: () => posted[posted.length - 1] };
}

test('catalog has 27 tv_* tools and netflix profiles, dentro de los límites del gateway', () => {
  const c = rig().tools.buildCatalog();
  assert.equal(c.family, 'tv');
  assert.deepEqual(c.tools.map(t => t.name).sort(), [...TV].sort());
  assert.deepEqual(c.profiles, [{ id: 'netflix:gc', label: 'Netflix · Carmen' }]);
  assert.ok(c.tools.length <= MAX_TOOLS && c.profiles.length <= MAX_PROFILES);
  for (const t of c.tools) {
    assert.ok(t.description && bytes(t.description) <= MAX_DESCRIPTION_BYTES, t.name + ': descripción');
    assert.equal(t.input_schema.type, 'object', t.name);
    assert.ok(bytes(t.input_schema) <= MAX_SCHEMA_BYTES, t.name + ': esquema');
    assert.ok(!JSON.stringify(t.input_schema).includes('$ref'), t.name + ': sin $ref');
    assert.ok(Number.isInteger(t.timeout_s) && t.timeout_s >= 1 && t.timeout_s <= 60, t.name + ': timeout_s');
    assert.equal(t.confirm, false, t.name + ': ninguna con confirm (la desactivaría para siempre)');
    assert.ok(['read', 'operate', 'sensitive', 'manage'].includes(t.level), t.name + ': level');
  }
  const nfx = c.tools.find(t => t.name === 'tv_netflix').input_schema;
  assert.deepEqual(nfx.required, ['action']);
  assert.ok(nfx.properties.action.enum.includes('play_last'));
});

// el mínimo del gateway por herramienta (fogar-gateway, services/tools/catalog.py, TOOL_FLOORS en feature/authz)
const FLOORS = { tv_state: 'read', tv_events: 'read', tv_activity: 'read', tv_links: 'read', tv_screenshot: 'sensitive', tv_show_html: 'sensitive',
  tv_click_at: 'sensitive', tv_click_text: 'sensitive', tv_type: 'operate', tv_open: 'operate', tv_admin_link: 'manage' };
const ORDER = ['read', 'operate', 'sensitive', 'manage'];

test('level: nunca por debajo del mínimo del gateway; sensitive/manage las que ven la pantalla o dan acceso', () => {
  const c = rig().tools.buildCatalog();
  for (const t of c.tools) assert.ok(ORDER.indexOf(t.level) >= ORDER.indexOf(FLOORS[t.name] || 'operate'), t.name);
  assert.deepEqual(c.tools.filter(t => ['sensitive', 'manage'].includes(t.level)).map(t => t.name).sort(),
    ['tv_admin_link', 'tv_click_at', 'tv_click_text', 'tv_screenshot', 'tv_show_html']);
  assert.equal(c.tools.find(t => t.name === 'tv_admin_link').level, 'manage');
});

test('sensitive/manage: not_allowed sin un admin en su privada (hogar, miembro, rol falso en el hogar); con admin u owner, sí', async () => {
  for (const audience of [{ kind: 'household' }, { kind: 'household', role: 'admin' }, { kind: 'person', user_id: 'u1', role: 'member' },
    { kind: 'person', user_id: 'u1' }, undefined]) {
    const r = rig();
    for (const [tool, args] of [['tv_admin_link', {}], ['tv_screenshot', {}], ['tv_click_text', { text: 'Play' }], ['tv_show_html', { html: '<b>x</b>' }]]) {
      await r.tools.dispatch({ type: 'tool_call', callId: 'c1', tool, args, audience }, async (id, b) => { r.posted.push([id, b]); });
      assert.deepEqual(r.last(), ['c1', { ok: false, error: 'not_allowed' }], `${tool} ${JSON.stringify(audience)}`);
    }
    assert.deepEqual(r.sent, [], 'no se crea ningún enlace ni captura');
  }
  for (const role of ['admin', 'owner']) {
    const r = rig();
    await r.call('tv_admin_link', {}, { ...ADMIN, role });
    assert.deepEqual(r.sent, [{ t: 'adminlink' }]);
    assert.deepEqual(r.who, [{ admin: true }], 'la orden va con permisos de admin');
  }
});

test('las órdenes van como miembro salvo que hable un admin en su privada', async () => {
  const r = rig();
  await r.call('tv_power', { state: 'on' });
  await r.call('tv_power', { state: 'on' }, { kind: 'person', user_id: 'u1', role: 'member' });
  await r.call('tv_power', { state: 'on' }, ADMIN);
  assert.deepEqual(r.who, [{ admin: false }, { admin: false }, { admin: true }]);
});

test('tv_media play/pause: dejan el vídeo en ese estado (want); playpause alterna', async () => {
  const r = rig();
  for (const action of ['play', 'pause', 'playpause']) await r.call('tv_media', { action });
  assert.deepEqual(r.sent, [{ t: 'pp', want: 'play' }, { t: 'pp', want: 'pause' }, { t: 'pp' }]);
});

test('tv_spotify activate: pasa la música a la tele, también en la conversación del hogar', async () => {
  const r = rig();
  await r.call('tv_spotify', { action: 'activate' });
  assert.equal(r.sent[0].a, 'activate');
  assert.deepEqual(r.last(), ['c1', { ok: true, result: { ok: 1 } }]);
});

test('tv_present / tv_update por el gateway: slides con `html` → invalid_args; texto e imágenes, sí', async () => {
  const r = rig();
  await r.call('tv_present', { kind: 'slides', data: { slides: [{ title: 'Hola' }, { html: '<img src=x onerror=fetch(1)>' }] } });
  assert.deepEqual(r.last(), ['c1', { ok: false, error: 'invalid_args' }]);
  await r.call('tv_update', { data: { slides: [{ html: '<b>x</b>' }] } });
  assert.deepEqual(r.last(), ['c1', { ok: false, error: 'invalid_args' }]);
  assert.deepEqual(r.sent, []);
  await r.call('tv_present', { kind: 'slides', data: { slides: [{ title: 'Hola', image: 'https://example.com/a.jpg', bullets: ['uno'] }] } });
  await r.call('tv_update', { data: { index: 1 } });
  assert.deepEqual(r.sent.map(m => m.t), ['present', 'stage']);
});


test('perfiles: solo los que cumplen el formato del gateway, como mucho 32', () => {
  const ps = [{ id: 'netflix:ok', label: 'Netflix · Ok' }, { id: 'Netflix:MAL', label: 'x' }, { id: 'netflix:sin-label', label: '' },
    ...Array.from({ length: 40 }, (_, i) => ({ id: 'netflix:p' + i, label: 'P' + i }))];
  const c = rig({ profiles: () => ps }).tools.buildCatalog();
  assert.equal(c.profiles.length, MAX_PROFILES);
  assert.deepEqual(c.profiles[0], { id: 'netflix:ok', label: 'Netflix · Ok' });
  assert.ok(c.profiles.every(p => /^[a-z0-9:_-]{1,64}$/.test(p.id) && p.label.length >= 1 && p.label.length <= 64));
});

test('dispatch posts result: la orden en proceso y {ok: true, result} con el call_id', async () => {
  const r = rig();
  await r.call('tv_power', { state: 'off' });
  assert.deepEqual(r.sent, [{ t: 'power', on: false }]);
  assert.deepEqual(r.posted, [['c1', { ok: true, result: { ok: 1 } }]]);
  await r.call('tv_state', {});
  assert.deepEqual(r.last(), ['c1', { ok: true, result: { title: 'x' } }]);
});

test('personal action without profile → personal_data (conversación del hogar o persona sin perfil enlazado)', async () => {
  for (const audience of [{ kind: 'household' }, { kind: 'person', user_id: 'u1', profile: null }, undefined]) {
    for (const action of ['watching', 'history', 'last', 'play_last']) {
      const r = rig();
      await r.tools.dispatch({ type: 'tool_call', callId: 'c9', tool: 'tv_netflix', args: { action, profile: 'Alfonso' }, audience }, async (id, b) => { r.posted.push([id, b]); });
      assert.deepEqual(r.posted, [['c9', { ok: false, error: 'personal_data' }]], `${action} ${JSON.stringify(audience)}`);
      assert.deepEqual(r.sent, [], 'no llega a Netflix');
    }
  }
});

test('personal action uses audience profile, not default (ni el que diga el agente)', async () => {
  const r = rig();
  await r.call('tv_netflix', { action: 'watching', title: 'Suits', profile: 'Alfonso' }, { kind: 'person', user_id: 'u1', profile: 'netflix:gc' });
  assert.deepEqual(r.sent, [{ t: 'netflix', op: 'watching', title: 'Suits', id: undefined, pid: 'netflix:gc' }]);
  await r.call('tv_netflix', { action: 'play_last' }, { kind: 'person', user_id: 'u1', profile: 'netflix:gc' });
  assert.equal(r.sent[1].pid, 'netflix:gc');
  assert.equal(r.sent[1].profile, undefined);
});

test('play/search/open por el gateway: el perfil por defecto; el `profile` que diga el agente no cuenta (como a invitados)', async () => {
  const r = rig();
  await r.call('tv_netflix', { action: 'play', title: 'Suits' }, { kind: 'person', user_id: 'u1', profile: 'netflix:gc' });
  assert.deepEqual(r.sent[0], { t: 'netflix', op: 'play', title: 'Suits', query: 'Suits', id: undefined, profile: undefined });
  for (const action of ['open', 'play', 'search']) await r.call('tv_netflix', { action, title: 'Suits', profile: 'Carmen' });
  assert.deepEqual(r.sent.slice(1).map(m => m.profile), [undefined, undefined, undefined]);
});

test('set_default_profile por el gateway: not_allowed, sin tocar Netflix', async () => {
  const r = rig();
  await r.call('tv_netflix', { action: 'set_default_profile', profile: 'Carmen' });
  assert.deepEqual(r.posted, [['c1', { ok: false, error: 'not_allowed' }]]);
  assert.deepEqual(r.sent, []);
});

test('tv_open por el gateway: solo webs públicas; nada de la red de casa, la propia tele ni otros esquemas', async () => {
  const r = rig();
  const ok = ['https://www.rtve.es/play/', 'elpais.com', 'recetas de lentejas', 'http://8.8.8.8/', 'https://[2606:4700::1111]/'];
  for (const url of ok) {
    await r.call('tv_open', { url });
    assert.deepEqual(r.last(), ['c1', { ok: true, result: { ok: 1 } }], url);
  }
  assert.deepEqual(r.sent.map(m => m.url), ['https://www.rtve.es/play/', 'https://elpais.com', 'https://www.google.com/search?q=recetas%20de%20lentejas',
    'http://8.8.8.8/', 'https://[2606:4700::1111]/'], 'se abre la URL ya comprobada');
  r.sent.length = 0;
  const no = ['http://localhost:8787/', 'localhost:3000', 'http://127.0.0.1:8787/api/state', '127.1.2.3', 'http://2130706433/', 'http://0x7f.0.0.1/',
    'http://10.0.0.1/', 'http://172.16.4.4/', 'http://192.168.1.1/admin', 'http://169.254.169.254/latest/', 'http://100.100.100.100/', 'http://0.0.0.0/',
    'http://[::1]/', 'http://[fe80::1]/', 'http://[fd00::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:192.168.1.1]/',
    'http://router/', 'http://tele.local/', 'https://foo.localhost/', 'http://nas.lan/', 'http://x.home.arpa/', 'http://x.internal/',
    'https://tele.example.org/#admin=1', 'https://TELE.example.org./', 'https://user@192.168.1.1/'];
  for (const url of no) {
    await r.call('tv_open', { url });
    assert.deepEqual(r.last(), ['c1', { ok: false, error: 'not_allowed' }], url);
  }
  for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'chrome://settings']) {
    await r.call('tv_open', { url });
    assert.deepEqual(r.last(), ['c1', { ok: false, error: 'invalid_args' }], url);
  }
  assert.deepEqual(r.sent, [], 'nada llega a la tele');
});

test('tv_open: un nombre público que resuelve a la red de casa (todas o alguna de sus IP) → not_allowed; sin DNS → host_not_found', async () => {
  const r = rig();
  for (const url of ['http://192-168-1-1.nip.io/', 'https://mixto.example.com/', 'http://[2002:c0a8:101::1]/']) {
    await r.call('tv_open', { url }, ADMIN);
    assert.deepEqual(r.last(), ['c1', { ok: false, error: 'not_allowed' }], url + ' (ni para un admin)');
  }
  await r.call('tv_open', { url: 'https://nx.example/' });
  assert.deepEqual(r.last(), ['c1', { ok: false, error: 'host_not_found' }]);
  assert.deepEqual(r.sent, []);
});

test('páginas de cuenta: tv_links → personal_data sin admin; tv_state sin ruta ni título; Netflix y Spotify normales, intactos', async () => {
  for (const url of ['https://mail.google.com/mail/u/0/#inbox', 'https://www.netflix.com/account', 'https://www.netflix.com/es/YourAccount',
    'https://www.spotify.com/es/account/overview/', 'https://accounts.spotify.com/es/login', 'https://myaccount.google.com/',
    'https://drive.google.com/drive/my-drive', 'https://calendar.google.com/calendar/r', 'https://www.youtube.com/feed/history',
    'https://www.youtube.com/account']) {
    const r = rig({ state: { url, title: 'Recibidos - ana@example.com' } });
    await r.call('tv_links', {});
    assert.deepEqual(r.last(), ['c1', { ok: false, error: 'personal_data' }], url);
    await r.call('tv_state', {});
    const s = r.last()[1].result;
    assert.equal(s.url, new URL(url).origin + '/', url);
    assert.equal(s.title, null);
    await r.call('tv_links', {}, ADMIN);
    assert.equal(r.last()[1].ok, true, 'un admin en su privada sí');
    await r.call('tv_state', {}, ADMIN);
    assert.equal(r.last()[1].result.url, url);
  }
  for (const url of ['https://www.netflix.com/browse', 'https://www.netflix.com/watch/81234?trackId=1', 'https://open.spotify.com/playlist/37i9',
    'https://www.spotify.com/es/premium/']) {
    const r = rig({ state: { url, title: 'Netflix' } });
    await r.call('tv_links', { filter: 'Play' });
    assert.equal(r.last()[1].ok, true, url);
    await r.call('tv_state', {});
    assert.deepEqual(r.last()[1].result, { url: url.split('?')[0], title: 'Netflix' }, 'sin query, con título');
  }
});

test('tv_links sin admin: href sin query ni #; si la página pasa a ser de cuenta mientras se leen, personal_data', async () => {
  const items = [{ text: 'A', href: 'https://example.com/v?t=tok#x', x: 1, y: 2 }, { text: 'B', x: 3, y: 4 }];
  const r = rig({ cmd: async () => ({ items: structuredClone(items) }), state: { url: 'https://example.com/' } });
  await r.call('tv_links', {});
  assert.deepEqual(r.last()[1].result.items, [{ text: 'A', href: 'https://example.com/v', x: 1, y: 2 }, { text: 'B', x: 3, y: 4 }]);
  await r.call('tv_links', {}, ADMIN);
  assert.deepEqual(r.last()[1].result.items, items, 'un admin, enteros');
  let n = 0;
  const urls = ['https://example.com/', 'https://mail.google.com/mail/u/0/'];
  const io2 = rig({ cmd: async () => ({ items }) });
  const tools = createGatewayTools({ io: { cmd: async () => ({ items }), state: async () => ({ url: urls[Math.min(n++, 1)] }), events: async () => ({}) },
    log: { info() {}, warn() {} }, normUrl, self: [SELF], lookup: fakeLookup });
  await tools.dispatch({ type: 'tool_call', callId: 'c2', tool: 'tv_links', args: {}, audience: { kind: 'household' } }, async (id, b) => { io2.posted.push([id, b]); });
  assert.deepEqual(io2.posted, [['c2', { ok: false, error: 'personal_data' }]]);
});

test('tv_state: la URL sin query ni #; las de la propia tele, tal cual', async () => {
  for (const [url, out] of [['https://example.com/a?token=abc#x', 'https://example.com/a'], [SELF + '/stage.html#k', SELF + '/stage.html'],
    ['about:blank', 'about:blank'], ['', ''], ['data:text/html,<b>secreto</b>', 'data:']]) {
    const r = rig({ state: { url } });
    await r.call('tv_state', {});
    assert.equal(r.last()[1].result.url, out, url);
  }
});

test('tv_spotify por el gateway: la cuenta es del titular; su biblioteca no sale, aunque pregunte una persona', async () => {
  const r = rig({ cmd: async m => { r.sent.push(m); return m.a === 'now' ? { title: 'Despechá', liked: true, colors: {} } : { ok: 1 }; } });
  for (const audience of [{ kind: 'household' }, { kind: 'person', user_id: 'u1', profile: 'netflix:gc' }]) {
    for (const action of ['recent', 'playlists']) {
      await r.call('tv_spotify', { action }, audience);
      assert.deepEqual(r.last(), ['c1', { ok: false, error: 'personal_data' }], action);
    }
    for (const uri of ['liked', 'spotify:collection', 'spotify:user:abc:collection']) {
      await r.call('tv_spotify', { action: 'uri', uri }, audience);
      assert.deepEqual(r.last(), ['c1', { ok: false, error: 'personal_data' }], uri);
    }
    await r.call('tv_spotify', { action: 'like' }, audience);
    assert.deepEqual(r.last(), ['c1', { ok: false, error: 'not_allowed' }]);
  }
  assert.deepEqual(r.sent, []);
  await r.call('tv_spotify', { action: 'now' });
  assert.deepEqual(r.last(), ['c1', { ok: true, result: { title: 'Despechá', colors: {} } }], 'now, sin liked');
  await r.call('tv_spotify', { action: 'queue_add', uri: 'spotify:track:1' });
  assert.deepEqual(r.last(), ['c1', { ok: true, result: { ok: 1 } }]);
});

test('tv_idle por el gateway: show y get, sí; set (ajustes de la tele) solo si habla un admin', async () => {
  const r = rig();
  await r.call('tv_idle', { op: 'set', cfg: { privacy: { on: false } } });
  assert.deepEqual(r.last(), ['c1', { ok: false, error: 'not_allowed' }]);
  await r.call('tv_idle', { op: 'set', cfg: { privacy: { on: false } } }, { kind: 'person', user_id: 'u1', role: 'member' });
  assert.deepEqual(r.last(), ['c1', { ok: false, error: 'not_allowed' }]);
  assert.deepEqual(r.sent, []);
  await r.call('tv_idle', { op: 'show' });
  await r.call('tv_idle', { op: 'get' });
  await r.call('tv_idle', { op: 'set', cfg: { mode: 'night' } }, ADMIN);
  assert.deepEqual(r.sent.map(m => m.op), ['show', 'get', 'set']);
});

test('tv_idle get sin admin: ni ubicación ni horarios ni la lista de privacidad; con admin, entero', async () => {
  const full = { cfg: { mode: 'auto', idleMin: 10, music: true, calm: false, city: 'Madrid', lat: 40.4, lon: -3.7, tz: 'Europe/Madrid', bed: '23:30',
    wake: '07:00', perDay: true, week: { mon: { bed: '23:00', wake: '06:30' } }, privacy: { on: true, show: ['spotify'], until: 1 }, usage: true },
  profile: 'day', weather: { temp: 20 }, url: 'http://127.0.0.1:8787/idle.html', idle: false, idleInMin: 4 };
  const r = rig({ cmd: async () => structuredClone(full) });
  await r.call('tv_idle', { op: 'get' });
  const got = r.last()[1].result;
  assert.deepEqual(got, { cfg: { mode: 'auto', idleMin: 10, music: true, calm: false, privacy: { on: true } }, profile: 'day', weather: { temp: 20 },
    idle: false, idleInMin: 4 });
  assert.ok(!/Madrid|40\.4|23:30|07:00/.test(JSON.stringify(got)));
  await r.call('tv_idle', { op: 'get' }, ADMIN);
  assert.deepEqual(r.last()[1].result, full);
});

test('handler throw → internal_error, sin argumentos ni mensaje en el log', async () => {
  const r = rig({ cmd: async () => { throw new Error('secreto: texto del usuario'); } });
  await r.call('tv_type', { text: 'contraseña123' });
  assert.deepEqual(r.posted, [['c1', { ok: false, error: 'internal_error' }]]);
  assert.ok(r.logs.length > 0);
  for (const l of r.logs) assert.ok(!/contraseña|secreto/.test(l), l);
});

test('argumentos que no cumplen el esquema → invalid_args, sin tocar la tele; herramienta desconocida → unknown_tool', async () => {
  const r = rig();
  await r.call('tv_power', { state: 'medio' });
  assert.deepEqual(r.last(), ['c1', { ok: false, error: 'invalid_args' }]);
  await r.call('tv_nope', {});
  assert.deepEqual(r.last(), ['c1', { ok: false, error: 'unknown_tool' }]);
  assert.deepEqual(r.sent, []);
});

test('errores de la tele: un código va como error; un texto para la persona, dentro del resultado', async () => {
  const r = rig({ cmd: async m => (m.t === 'power' ? { error: 'tv_not_configured' } : { error: 'No encuentro «X» en Netflix' }) });
  await r.call('tv_power', { state: 'on' });
  assert.deepEqual(r.last(), ['c1', { ok: false, error: 'tv_not_configured' }]);
  await r.call('tv_netflix', { action: 'play', title: 'X' });
  assert.deepEqual(r.last(), ['c1', { ok: true, result: { error: 'No encuentro «X» en Netflix' } }]);
});

test('el registro solo lleva nombres de herramienta del catálogo, nunca el `tool` que mande el gateway tal cual', async () => {
  const r = rig();
  await r.tools.dispatch({ type: 'tool_call', callId: 'c1', tool: 'tv_x mi-dato-privado', args: {}, audience: null }, async () => { throw new Error('x'); });
  await r.tools.dispatch({ type: 'tool_call', callId: 'c2', tool: 'otro-dato-privado', args: {}, audience: null }, async () => 500);
  assert.equal(r.logs.length, 2);
  for (const l of r.logs) assert.ok(!/privado/.test(l), l);
});

test('si el POST del resultado falla, se apunta sin datos y no rompe nada', async () => {
  const r = rig();
  await r.tools.dispatch({ type: 'tool_call', callId: 'c1', tool: 'tv_type', args: { text: 'hola privado' }, audience: { kind: 'household' } },
    async () => { throw new Error('red caída'); });
  assert.ok(r.logs.some(l => /tools/.test(l)));
  for (const l of r.logs) assert.ok(!/hola privado/.test(l), l);
});

test('una llamada que llega pasado su plazo (deadline_ms) no se ejecuta: el gateway ya la dio por caducada', async () => {
  const t = rig();
  await t.tools.dispatch({ type: 'tool_call', callId: 'c1', tool: 'tv_power', args: { state: 'off' }, audience: { kind: 'household' }, deadlineMs: Date.now() - 1000 },
    async (id, body) => { t.posted.push([id, body]); return 204; });
  assert.deepEqual(t.sent, []);
  assert.deepEqual(t.posted, []);
  await t.tools.dispatch({ type: 'tool_call', callId: 'c2', tool: 'tv_power', args: { state: 'off' }, audience: { kind: 'household' }, deadlineMs: Date.now() + 20_000 },
    async (id, body) => { t.posted.push([id, body]); return 204; });
  assert.equal(t.sent.length, 1, 'con plazo vigente, sí');
});

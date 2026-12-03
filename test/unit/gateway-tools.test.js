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

function rig({ cmd, profiles = () => [{ id: 'netflix:gc', label: 'Netflix · Carmen' }] } = {}) {
  const sent = [], posted = [], logs = [];
  const io = {
    cmd: cmd || (async m => { sent.push(m); return { ok: 1 }; }),
    state: async () => ({ title: 'x' }), events: async since => ({ since }),
  };
  const log = { info: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')) };
  const tools = createGatewayTools({ io, profiles, log, normUrl, self: [SELF, PUBLIC] });
  const post = async (id, body) => { posted.push([id, body]); return 204; };
  const call = (tool, args, audience = { kind: 'household' }) => tools.dispatch({ type: 'tool_call', callId: 'c1', tool, args, audience }, post);
  return { tools, sent, posted, logs, call, last: () => posted[posted.length - 1] };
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
    assert.equal(typeof t.confirm, 'boolean');
  }
  const nfx = c.tools.find(t => t.name === 'tv_netflix').input_schema;
  assert.deepEqual(nfx.required, ['action']);
  assert.ok(nfx.properties.action.enum.includes('play_last'));
});

test('salen con confirm (el gateway nunca se las ofrece al agente) las que un miembro no puede usar; las demás, no', () => {
  const c = rig().tools.buildCatalog();
  assert.deepEqual(c.tools.filter(t => t.confirm).map(t => t.name).sort(), ['tv_admin_link', 'tv_screenshot', 'tv_show_html']);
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

test('tv_screenshot por el gateway: not_allowed, sin pedir la captura', async () => {
  const r = rig();
  await r.call('tv_screenshot', {});
  assert.deepEqual(r.posted, [['c1', { ok: false, error: 'not_allowed' }]]);
  assert.deepEqual(r.sent, []);
});

test('una herramienta confirm que llegase igualmente (gateway con fallo) no se ejecuta: not_allowed', async () => {
  const r = rig();
  await r.call('tv_admin_link', {});
  assert.deepEqual(r.posted, [['c1', { ok: false, error: 'not_allowed' }]]);
  assert.deepEqual(r.sent, [], 'no se crea ningún enlace de administrador');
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

test('tv_idle por el gateway: show y get, sí; set (ajustes de la tele, solo del admin) → not_allowed', async () => {
  const r = rig();
  await r.call('tv_idle', { op: 'set', cfg: { privacy: { on: false } } });
  assert.deepEqual(r.last(), ['c1', { ok: false, error: 'not_allowed' }]);
  assert.deepEqual(r.sent, []);
  await r.call('tv_idle', { op: 'show' });
  await r.call('tv_idle', { op: 'get' });
  assert.deepEqual(r.sent.map(m => m.op), ['show', 'get']);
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

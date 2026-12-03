'use strict';
// Cliente de /events (remote/src/gateway/events.js) contra servidores HTTP locales que escriben los bytes exactos.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { createEventsClient } = require(path.join(__dirname, '..', 'remote', 'src', 'gateway', 'events'));

const KEY = 'sk-clave-secreta-123';
const sse = (type, o = {}, id) => `${id != null ? `id: ${id}\n` : ''}data: ${JSON.stringify({ type, ...o })}\n\n`;

/** Servidor local; `handler(req, res, n)` decide cada respuesta (n = nº de petición, desde 1). */
async function server(handler) {
  const f = { reqs: [], times: [], sockets: new Set() };
  const srv = http.createServer((req, res) => {
    f.reqs.push(req); f.times.push(Date.now());
    handler(req, res, f.reqs.length);
  });
  srv.on('connection', s => { f.sockets.add(s); s.on('close', () => f.sockets.delete(s)); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  f.base = `http://127.0.0.1:${srv.address().port}`;
  f.stop = () => { for (const s of f.sockets) s.destroy(); return new Promise(r => srv.close(r)); };
  return f;
}
const head = res => res.writeHead(200, { 'content-type': 'text/event-stream' });

function mk(f, o = {}) {
  const logs = [];
  const log = { info: (...a) => logs.push(a), warn: (...a) => logs.push(a) };
  const c = createEventsClient({ base: f.base, key: KEY, log, retryMs: 20, maxBackoffMs: 200, ...o });
  const got = [];
  c.on(e => got.push(e));
  return { c, got, logs };
}
/** Espera a que se cumpla una condición (sin dormir a ciegas). */
async function until(cond, ms = 3000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout esperando la condición');
    await new Promise(r => setTimeout(r, 5));
  }
}

test('abre con Bearer y audio=1', async () => {
  const f = await server((req, res) => { head(res); res.write(sse('ready', {}, 1)); });
  const { c, got } = mk(f);
  c.start();
  await until(() => got.length >= 1);
  c.stop(); await f.stop();
  const r = f.reqs[0];
  assert.equal(r.url, '/events?audio=1');
  assert.equal(r.headers.authorization, `Bearer ${KEY}`);
  assert.equal(r.headers.accept, 'text/event-stream');
  assert.equal(r.headers['last-event-id'], undefined);
});

test('emite ready y un push completo (turn_start, token, audio, turn_end) ya normalizado y con pcm Buffer', async () => {
  const pcm = Buffer.from([1, 0, 2, 0, 255, 127]);
  const f = await server((req, res) => {
    head(res);
    res.write(sse('ready', { conversation: 'c1' }, 1));
    res.write(sse('turn_start', { turn_id: 't1', conversation: 'c1', origin: 'push', by: null }, 2));
    res.write(sse('turn_start', { turn_id: 't2', conversation: 'c1', origin: 'user', by: { device_id: 'd9', name: 'Móvil', self: false } }, 3));
    res.write(sse('token', { turn_id: 't1', conversation: 'c1', text: 'Hola ñ' }, 4));
    res.write(sse('audio', { turn_id: 't1', conversation: 'c1', data: pcm.toString('base64') }));
    res.write(sse('turn_end', { turn_id: 't1', conversation: 'c1', reason: 'done' }, 5));
    res.write(sse('error', { code: 'TURN_ERROR', message: 'fallo', turn_id: 't3' }, 6));
  });
  const { c, got } = mk(f);
  c.start();
  await until(() => got.length >= 7);
  c.stop(); await f.stop();
  assert.deepEqual(got.slice(0, 2), [{ type: 'ready', conversation: 'c1' }, { type: 'turn_start', turnId: 't1', conversation: 'c1', origin: 'push', by: null }]);
  assert.deepEqual(got[2], { type: 'turn_start', turnId: 't2', conversation: 'c1', origin: 'user', by: { deviceId: 'd9', name: 'Móvil', self: false } });
  assert.deepEqual(got[3], { type: 'token', turnId: 't1', conversation: 'c1', text: 'Hola ñ' });
  assert.equal(got[4].type, 'audio');
  assert.ok(Buffer.isBuffer(got[4].pcm));
  assert.deepEqual(got[4].pcm, pcm);
  assert.equal(got[4].turnId, 't1');
  assert.deepEqual(got[5], { type: 'turn_end', turnId: 't1', conversation: 'c1', reason: 'done' });
  assert.deepEqual(got[6], { type: 'turn_error', turnId: 't3', message: 'fallo' });
});

test('al terminar el stream reabre con Last-Event-ID', async () => {
  const f = await server((req, res, n) => {
    head(res);
    if (n === 1) { res.write('retry: 10\n'); res.write(sse('ready', {}, 7)); res.write(sse('token', { turn_id: 't', text: 'x' }, 8)); res.write(sse('audio', { turn_id: 't', data: '' })); res.end(); }
    else { res.write(sse('ready', {})); }
  });
  const { c, got } = mk(f, { retryMs: 5000 });   // el `retry:` del gateway manda sobre retryMs
  c.start();
  await until(() => f.reqs.length >= 2 && got.filter(e => e.type === 'ready').length >= 2);
  assert.equal(c.lastId(), '8');
  assert.equal(c.state(), 'ok');
  c.stop(); await f.stop();
  assert.equal(f.reqs[1].headers['last-event-id'], '8');
});

test('un 500 pasa a reconnecting con espera creciente y vuelve a ok', async () => {
  const f = await server((req, res, n) => {
    if (n <= 3) { res.writeHead(500); return res.end('boom'); }
    head(res); res.write(sse('ready', {}, 1));
  });
  const { c, got } = mk(f, { retryMs: 30, maxBackoffMs: 1000 });
  c.start();
  await until(() => f.reqs.length >= 2);
  assert.equal(c.state(), 'reconnecting');
  await until(() => got.some(e => e.type === 'ready'));
  assert.equal(c.state(), 'ok');
  c.stop(); await f.stop();
  const gaps = f.times.slice(1).map((t, i) => t - f.times[i]);
  assert.ok(gaps[2] > gaps[0], `la espera crece: ${gaps}`);
});

test('el tope maxBackoffMs limita la espera', async () => {
  const f = await server((req, res) => { res.writeHead(502); res.end(); });
  const { c } = mk(f, { retryMs: 20, maxBackoffMs: 40 });
  c.start();
  await until(() => f.reqs.length >= 6);
  c.stop(); await f.stop();
  const gaps = f.times.slice(1).map((t, i) => t - f.times[i]);
  assert.ok(Math.max(...gaps) < 200, `gaps ${gaps}`);
});

test('401 emite rejected y no reintenta', async () => {
  const f = await server((req, res) => { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"detail":"invalid"}'); });
  const { c, got } = mk(f);
  c.start();
  await until(() => got.length >= 1);
  await new Promise(r => setTimeout(r, 120));
  assert.deepEqual(got, [{ type: 'rejected' }, { type: 'stopped' }]);
  assert.equal(f.reqs.length, 1);
  assert.equal(c.state(), 'off');
  await f.stop();
});

test('403 emite refused y no reintenta', async () => {
  const f = await server((req, res) => { res.writeHead(403, { 'content-type': 'application/json' }); res.end('{"detail":"missing_scope"}'); });
  const { c, got } = mk(f);
  c.start();
  await until(() => got.length >= 1);
  await new Promise(r => setTimeout(r, 120));
  assert.deepEqual(got, [{ type: 'refused', reason: 'missing_scope' }, { type: 'stopped' }]);
  assert.equal(f.reqs.length, 1);
  assert.equal(c.state(), 'off');
  await f.stop();
});

test('stop() corta el stream y no reabre', async () => {
  let closed = false;
  const f = await server((req, res) => { head(res); res.write(sse('ready', {}, 1)); req.on('close', () => { closed = true; }); });
  const { c, got } = mk(f);
  c.start();
  await until(() => got.length >= 1);
  c.stop();
  assert.equal(c.state(), 'off');
  await until(() => closed);
  await new Promise(r => setTimeout(r, 120));
  assert.equal(f.reqs.length, 1);
  assert.equal(c.state(), 'off');
  await f.stop();
});

test('ignora tipos desconocidos y JSON roto', async () => {
  const f = await server((req, res) => {
    head(res);
    res.write(sse('ready', {}, 1));
    res.write(sse('tool_call', { phase: 'start' }, 2));
    res.write(sse('futuro', { x: 1 }, 3));
    res.write('id: 4\ndata: {no es json\n\n');
    res.write(sse('token', { turn_id: 't', text: 'a' }, 5));
  });
  const { c, got } = mk(f);
  c.start();
  await until(() => got.length >= 2);
  c.stop(); await f.stop();
  assert.deepEqual(got.map(e => e.type), ['ready', 'token']);
});

test('ningún log contiene la clave', async () => {
  const f = await server((req, res, n) => {
    if (n === 1) { res.writeHead(500); return res.end(KEY); }
    head(res); res.write(sse('ready', {}, 1)); res.end();
  });
  const { c, got, logs } = mk(f);
  c.start();
  await until(() => f.reqs.length >= 3 && got.length >= 1);
  c.stop(); await f.stop();
  assert.ok(logs.length > 0);
  assert.ok(!JSON.stringify(logs.map(a => a.map(x => x instanceof Error ? x.message + x.stack : x))).includes(KEY));
});

test('un retry: 0 del gateway no provoca un bucle caliente', async () => {
  const f = await server((req, res) => { head(res); res.write('retry: 0\n\n'); res.write(sse('ready', {}, 1)); res.end(); });
  const { c } = mk(f, { retryMs: 20, maxBackoffMs: 5000 });
  c.start();
  await new Promise(r => setTimeout(r, 700));
  c.stop(); await f.stop();
  assert.ok(f.reqs.length <= 5, `demasiadas conexiones: ${f.reqs.length}`);
  assert.ok(f.reqs.length >= 2);
});

test('tras retry: 0 el backoff de un 500 sigue siendo mayor que cero y crece', async () => {
  const f = await server((req, res, n) => {
    if (n === 1) { head(res); res.write('retry: 0\n\n'); return res.end(); }
    res.writeHead(500); res.end();
  });
  const { c } = mk(f, { retryMs: 20, maxBackoffMs: 5000 });
  c.start();
  await until(() => f.reqs.length >= 4, 5000);
  c.stop(); await f.stop();
  const gaps = f.times.slice(1, 4).map((t, i) => t - f.times[i]);
  assert.ok(gaps.every(g => g >= 150), `esperas ${gaps}`);
  assert.ok(gaps[2] > gaps[1], `crece: ${gaps}`);
});

test('si el bucle falla de forma inesperada, el estado pasa a off y avisa con stopped (I7)', async () => {
  const logs = [];
  const log = { info: (...a) => logs.push(a), warn: (...a) => logs.push(a) };
  const c = createEventsClient({ base: 'http://127.0.0.1:9', key: KEY, log, retryMs: 20, fetchImpl: /** @type {any} */ (async () => null) });
  const got = [];
  c.on(e => got.push(e));
  c.start();
  await until(() => got.length >= 1, 1000);
  assert.deepEqual(got, [{ type: 'stopped' }]);
  assert.equal(c.state(), 'off');
});

test('un 403 también avisa con stopped tras refused; stop() no lo emite (I7)', async () => {
  const f = await server((req, res) => { res.writeHead(403); res.end('{}'); });
  const { c, got } = mk(f);
  try {
    c.start();
    await until(() => got.length >= 2, 1000);
    assert.deepEqual(got.map(e => e.type), ['refused', 'stopped']);
  } finally { c.stop(); await f.stop(); }
  const f2 = await server((req, res) => { head(res); res.write(sse('ready', {}, 1)); });
  const b = mk(f2);
  try {
    b.c.start();
    await until(() => b.got.length >= 1);
    b.c.stop();
    await new Promise(r => setImmediate(r));
    assert.deepEqual(b.got.map(e => e.type), ['ready']);
  } finally { b.c.stop(); await f2.stop(); }
});

test('un stream que vivió más de longMs y acaba bien se reabre en el acto, sin la espera del retry (I1)', async () => {
  let endedAt = 0;
  const f = await server((req, res, n) => {
    head(res);
    res.write(sse('ready', {}, n));
    if (n === 1) setTimeout(() => { endedAt = Date.now(); res.end(); }, 150);   // vive más que longMs (50)
  });
  const { c } = mk(f, { retryMs: 2000, maxBackoffMs: 5000, longMs: 50 });
  try {
    c.start();
    await until(() => f.reqs.length >= 2, 1500);
    const gap = f.times[1] - endedAt;
    assert.ok(gap < 200, `reabre en ${gap} ms (sin arreglo esperaría retryMs = 2000)`);
  } finally { c.stop(); await f.stop(); }
});

test('un stream que acaba bien antes de longMs sigue esperando el retry (I1)', async () => {
  let endedAt = 0;
  const f = await server((req, res, n) => {
    head(res);
    res.write(sse('ready', {}, n));
    if (n === 1) { endedAt = Date.now(); res.end(); }
  });
  const { c } = mk(f, { retryMs: 300, maxBackoffMs: 5000, longMs: 5000 });
  try {
    c.start();
    await until(() => f.reqs.length >= 2, 2000);
    const gap = f.times[1] - endedAt;
    assert.ok(gap >= 250, `espera ${gap} ms (≥ el suelo)`);
  } finally { c.stop(); await f.stop(); }
});

// ───────── herramientas para el agente (#480): catálogo al abrir y tool_call → POST del resultado

/** Gateway de mentira: /events con `stream(res, n)` (n = nº de stream), y apunta los PUT del catálogo y los POST de resultados. */
async function toolsGateway(stream, { putStatus = 200 } = {}) {
  const g = { puts: [], posts: [], streams: 0 };
  const f = await server((req, res) => {
    let b = ''; req.on('data', d => { b += d; });
    if (req.url === '/tools/catalog' && req.method === 'PUT') return req.on('end', () => { g.puts.push({ auth: req.headers.authorization, body: JSON.parse(b) }); res.writeHead(putStatus); res.end('{"warnings":[]}'); });
    if (req.url.startsWith('/tools/calls/') && req.method === 'POST') return req.on('end', () => { g.posts.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(b) }); res.writeHead(204); res.end(); });
    head(res); stream(res, ++f.streams);
  });
  return Object.assign(f, g);
}
const CATALOG = { family: 'tv', tools: [], profiles: [] };

test('al abrir /events (tras ready) declara el catálogo con PUT /tools/catalog', async () => {
  const f = await toolsGateway(res => res.write(sse('ready', {}, 1)));
  const { c } = mk(f, { tools: { buildCatalog: () => CATALOG, dispatch: async () => {} } });
  try {
    c.start();
    await until(() => f.puts.length >= 1);
    assert.deepEqual(f.puts[0], { auth: `Bearer ${KEY}`, body: CATALOG });
  } finally { c.stop(); await f.stop(); }
});

test('catalog re-sent on reconnect (pasada la gracia); el corte normal de ~25 s, sin cambios, no lo repite', async () => {
  // un stream que acaba y se reabre al momento: dentro de la gracia del gateway el catálogo sigue allí
  const quick = await toolsGateway((res, n) => { res.write(sse('ready', {}, n)); if (n < 3) res.end(); });
  const a = mk(quick, { retryMs: 10, tools: { buildCatalog: () => CATALOG, dispatch: async () => {} }, graceMs: 5000 });
  try {
    a.c.start();
    await until(() => quick.streams >= 3 && a.got.filter(e => e.type === 'ready').length >= 3);
    await new Promise(r => setTimeout(r, 50));
    assert.equal(quick.puts.length, 1);
  } finally { a.c.stop(); await quick.stop(); }
  // reconexión tras un hueco mayor que la gracia: se vuelve a declarar
  const slow = await toolsGateway((res, n) => { res.write(sse('ready', {}, n)); if (n < 2) res.end(); });
  const b = mk(slow, { retryMs: 10, tools: { buildCatalog: () => CATALOG, dispatch: async () => {} }, graceMs: 0 });
  try {
    b.c.start();
    await until(() => slow.puts.length >= 2);
  } finally { b.c.stop(); await slow.stop(); }
  // y si el catálogo cambió (un perfil nuevo), en el siguiente ready aunque sea dentro de la gracia
  let profiles = [];
  const open = [];
  const changed = await toolsGateway((res, n) => { res.write(sse('ready', {}, n)); open.push(res); });
  const d = mk(changed, { retryMs: 10, tools: { buildCatalog: () => ({ ...CATALOG, profiles }), dispatch: async () => {} }, graceMs: 5000 });
  try {
    d.c.start();
    await until(() => changed.puts.length >= 1);
    profiles = [{ id: 'netflix:x', label: 'X' }];
    open[0].end();
    await until(() => changed.puts.length >= 2);
    assert.deepEqual(changed.puts[1].body.profiles, profiles);
  } finally { d.c.stop(); await changed.stop(); }
});

test('un PUT rechazado se reintenta en el siguiente ready y se apunta una vez, sin datos', async () => {
  const f = await toolsGateway((res, n) => { res.write(sse('ready', {}, n)); if (n < 3) res.end(); }, { putStatus: 403 });
  const { c, logs } = mk(f, { retryMs: 10, tools: { buildCatalog: () => CATALOG, dispatch: async () => {} }, graceMs: 5000 });
  try {
    c.start();
    await until(() => f.puts.length >= 3);
    assert.equal(logs.filter(l => /catálogo/.test(l.join(' '))).length, 1);
  } finally { c.stop(); await f.stop(); }
});

test('tool_call (con call_id) va a dispatch, que contesta con POST /tools/calls/{call_id}; no se reenvía a los oyentes', async () => {
  const ev = { type: 'tool_call', call_id: 'abc123', tool: 'tv_power', args: { state: 'on' }, audience: { kind: 'person', user_id: 'u1', profile: 'netflix:x' }, conversation: 'c1', deadline_ms: 99 };
  const f = await toolsGateway(res => { res.write(sse('ready', {}, 1)); res.write(sse('tool_call', ev)); });
  const seen = [];
  const tools = { buildCatalog: () => CATALOG, dispatch: async (e, post) => { seen.push(e); await post(e.callId, { ok: true, result: { ok: 1 } }); } };
  const { c, got } = mk(f, { tools });
  try {
    c.start();
    await until(() => f.posts.length >= 1);
    assert.deepEqual(seen, [{ type: 'tool_call', callId: 'abc123', tool: 'tv_power', args: { state: 'on' }, audience: { kind: 'person', user_id: 'u1', profile: 'netflix:x' }, conversation: 'c1', deadlineMs: 99 }]);
    assert.deepEqual(f.posts[0], { url: '/tools/calls/abc123', auth: `Bearer ${KEY}`, body: { ok: true, result: { ok: 1 } } });
    assert.deepEqual(got.map(e => e.type), ['ready']);
  } finally { c.stop(); await f.stop(); }
});

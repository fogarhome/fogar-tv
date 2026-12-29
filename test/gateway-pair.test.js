'use strict';
// Encontrar el Fogar Gateway y emparejarse (remote/src/gateway/discover.js y pair.js) y las órdenes del mando
// (remote/src/features/gateway.js), contra un gateway falso por HTTP.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const R = p => require(path.join(__dirname, '..', 'remote', 'src', p));
const discover = R('gateway/discover');
const pair = R('gateway/pair');
const { createGatewayFeature } = R('features/gateway');
const { createGatewayLink } = R('gateway/link');
const { createGatewayStore } = R('gateway/store');

const nolog = { info() {}, warn() {} };

/** Gateway falso: well-known y POST /pair con el código 123456. */
async function fakeGw({ service = 'fogar-gateway', code = '123456', status } = {}) {
  const got = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      const send = (s, j) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
      if (req.method === 'GET' && req.url === '/.well-known/fogar-gateway') return send(200, { service, version: '2.0.0', name: 'green-house', instance_id: 'b05b7beb649879e8' });
      if (req.method === 'POST' && req.url === '/pair') {
        const j = JSON.parse(body); got.push(j);
        if (status) return send(status, {});
        if (j.code !== code) return send(400, { detail: 'invalid or expired code' });
        return send(201, { client_id: 'c1', name: body.name, token: 'clave-secreta', scopes: j.scopes, gateway: { name: 'green-house', version: '2.0.0' } });
      }
      send(404, {});
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  return { got, port, host: `127.0.0.1:${port}`, stop: () => new Promise(r => srv.close(r)) };
}

test('endpoints: lo que escribe una persona → http y ws con el puerto 8004 por defecto', () => {
  assert.deepEqual(discover.endpoints('green-house'), { http: 'http://green-house:8004', ws: 'ws://green-house:8004/ws/stream', host: 'green-house' });
  assert.equal(discover.endpoints('green-house:9000').ws, 'ws://green-house:9000/ws/stream');
  assert.equal(discover.endpoints('ws://gh:8004/ws/stream').http, 'http://gh:8004');
  assert.equal(discover.endpoints('https://fogar.example:8443').ws, 'wss://fogar.example:8443/ws/stream');
  assert.equal(discover.endpoints('https://fogar.example:8004').http, 'https://fogar.example:8004');
  assert.deepEqual(discover.endpoints('https://fogar.example'), { http: 'https://fogar.example', ws: 'wss://fogar.example/ws/stream', host: 'fogar.example' });
  assert.equal(discover.endpoints('wss://fogar.example:443/ws/stream').http, 'https://fogar.example', ':443 explícito = sin puerto');
  assert.equal(discover.endpoints(''), null);
  assert.equal(discover.endpoints('ftp://x'), null);
});

test('probe: solo cuenta un Fogar de verdad', async () => {
  const ok = await fakeGw(), other = await fakeGw({ service: 'otro' });
  try {
    const g = await discover.probe(ok.host);
    assert.equal(g.name, 'green-house');
    assert.equal(g.version, '2.0.0');
    assert.equal(g.ws, `ws://${ok.host}/ws/stream`);
    assert.equal(await discover.probe(other.host), null);
    assert.equal(await discover.probe('127.0.0.1:1'), null);
  } finally { await ok.stop(); await other.stop(); }
});

test('tailnetHosts: equipos en línea por su nombre de MagicDNS', () => {
  const st = { Self: { DNSName: 'yo.ts.net.' }, Peer: {
    a: { DNSName: 'green-house.ts.net.', Online: true }, b: { DNSName: 'mac.ts.net.', Online: false }, c: { HostName: 'pi', Online: true } } };
  assert.deepEqual(discover.tailnetHosts(st), ['green-house.ts.net', 'pi']);
  assert.deepEqual(discover.tailnetHosts(null), []);
});

test('find: una dirección a mano es la única (aunque no responda); si no, este equipo y, si no, la tailnet', async () => {
  const asked = [];
  const probeImpl = async h => { asked.push(h); return h === 'pi' || h === 'gh' || h === '127.0.0.1' && local ? { host: h, name: h } : null; };
  let local = true;
  const tailscale = async () => ({ Peer: { a: { HostName: 'pi', Online: true }, b: { HostName: 'gh', Online: true }, c: { HostName: 'x', Online: true } } });

  let r = await discover.find({ manual: 'ws://amano:8004/ws/stream', probeImpl, tailscale });
  assert.deepEqual(r, { manual: true, found: [] });
  assert.deepEqual(asked, ['ws://amano:8004/ws/stream'], 'no se busca otro');

  asked.length = 0;
  r = await discover.find({ probeImpl, tailscale });
  assert.deepEqual(r.found.map(g => [g.host, g.where]), [['127.0.0.1', 'local']]);
  assert.deepEqual(asked, ['127.0.0.1'], 'con uno en este equipo no se mira la tailnet');

  local = false; asked.length = 0;
  r = await discover.find({ probeImpl, tailscale });
  assert.deepEqual(r.found.map(g => [g.host, g.where]), [['pi', 'tailnet'], ['gh', 'tailnet']]);
});

test('redeem pide scopes [\'conversations:write\', \'tools:provide\'] y lee token: manda tipo screen y lo que sabe reproducir; errores claros y genéricos', async () => {
  const g = await fakeGw();
  const base = `http://${g.host}`;
  try {
    assert.deepEqual(await pair.redeem({ http: base, code: '12 34 56', name: 'Salón', installationId: 'i'.repeat(32) }), { key: 'clave-secreta', name: 'green-house', version: '2.0.0' });
    assert.deepEqual(g.got[0], { code: '123456', name: 'Salón', client_type: 'screen', output_mode: ['audio', 'text', 'status'], scopes: ['conversations:write', 'tools:provide'], installation_id: 'i'.repeat(32) });
    assert.deepEqual(await pair.redeem({ http: base, code: '999999', name: 'x' }), { error: 'Código no válido o caducado' });
    assert.deepEqual(await pair.redeem({ http: base, code: '12', name: 'x' }), { error: 'El código son 6 cifras' });
    assert.equal(g.got.length, 2, 'un código mal formado no llega al gateway');
    assert.deepEqual(await pair.redeem({ http: 'http://127.0.0.1:1', code: '123456', name: 'x' }), { error: 'El gateway no responde' });
  } finally { await g.stop(); }
  const busy = await fakeGw({ status: 429 });
  try { assert.match((await pair.redeem({ http: `http://${busy.host}`, code: '123456', name: 'x' })).error, /espera/); } finally { await busy.stop(); }
});

test('localCode pasa --scope conversations:write y tools:provide: `fogar-gw --json pair --type screen --name … --no-wait`', async () => {
  let args = null;
  const exec = (cmd, a, o, cb) => { args = [cmd, ...a]; cb(null, JSON.stringify({ id: 'p1', code: '482913', expires_at: 'x' })); };
  assert.deepEqual(await pair.localCode({ name: 'Salón', agent: 'salon', exec }), { code: '482913' });
  assert.deepEqual(args, ['fogar-gw', '--json', 'pair', '--type', 'screen', '--name', 'Salón', '--agent', 'salon', '--allowed-agent', 'salon', '--scope', 'conversations:write', '--scope', 'tools:provide', '--no-wait']);
  await pair.localCode({ name: 'Salón', agent: '', exec });
  assert.deepEqual(args, ['fogar-gw', '--json', 'pair', '--type', 'screen', '--name', 'Salón', '--scope', 'conversations:write', '--scope', 'tools:provide', '--no-wait'], 'sin agente: lo decide el Gateway');
  const missing = (c, a, o, cb) => cb(Object.assign(new Error('x'), { code: 'ENOENT' }), '');
  assert.deepEqual(await pair.localCode({ name: 'x', agent: 'a', exec: missing }), { error: 'fogar-gw no está instalado en este equipo' });
  const junk = (c, a, o, cb) => cb(null, 'no json');
  assert.ok('error' in await pair.localCode({ name: 'x', agent: 'a', exec: junk }));
});

test('redeem sin token en la respuesta da «El gateway no ha devuelto la clave»', async () => {
  const fetchImpl = async () => ({ status: 201, json: async () => ({ client_key: 'vieja', gateway: {} }) });
  assert.deepEqual(await pair.redeem({ http: 'http://x', code: '123456', name: 'x', fetchImpl }), { error: 'El gateway no ha devuelto la clave' });
});

const wellKnown = () => ({ ok: true, json: async () => ({ service: 'fogar-gateway', version: '5.1.0', instance_id: 'i' }) });

test('probe de un nombre de otro equipo prueba solo https y da wss; sin https no cae a http en claro', async () => {
  const urls = [];
  const fetchImpl = async u => { urls.push(u); return String(u).startsWith('https:') ? wellKnown() : { ok: false }; };
  const g = await discover.probe('green-house:8004', { fetchImpl });
  assert.deepEqual(urls, ['https://green-house:8004/.well-known/fogar-gateway']);
  assert.equal(g.http, 'https://green-house:8004');
  assert.equal(g.ws, 'wss://green-house:8004/ws/stream');
  urls.length = 0;
  const onlyHttp = async u => { urls.push(u); if (String(u).startsWith('https:')) throw new Error('tls'); return wellKnown(); };
  const h = await discover.probe('green-house:8004', { fetchImpl: onlyHttp });
  assert.deepEqual(urls, ['https://green-house:8004/.well-known/fogar-gateway']);
  assert.equal(h, null);
  urls.length = 0; // escrito con http:// a propósito, sí
  assert.equal((await discover.probe('http://green-house:8004', { fetchImpl: onlyHttp })).ws, 'ws://green-house:8004/ws/stream');
  assert.deepEqual(urls, ['http://green-house:8004/.well-known/fogar-gateway']);
});

test('probe de un nombre sin esquema ni puerto sigue el orden del contrato (5.2.1: 8444…18443; 5.2.0: 443, 8443; 5.1: 8004 https; http en claro, no)', async () => {
  const wk = '/.well-known/fogar-gateway';
  const all = ['8444', '8445', '9443', '10443', '18443'].map(p => `https://x.ts.net:${p}${wk}`)
    .concat(['https://x.ts.net' + wk, 'https://x.ts.net:8443' + wk, 'https://x.ts.net:8004' + wk]);
  const urls = [];
  const fetchImpl = ok => async u => { urls.push(u); return ok(String(u)) ? wellKnown() : { ok: false }; };
  const g = await discover.probe('x.ts.net', { fetchImpl: fetchImpl(() => true) });
  assert.deepEqual(urls, [all[0]]);
  assert.deepEqual([g.http, g.ws], ['https://x.ts.net:8444', 'wss://x.ts.net:8444/ws/stream']);
  urls.length = 0;
  assert.equal((await discover.probe('x.ts.net', { fetchImpl: fetchImpl(u => u.includes(':8445')) })).http, 'https://x.ts.net:8445');
  assert.deepEqual(urls, all.slice(0, 2));
  urls.length = 0;
  assert.equal((await discover.probe('x.ts.net', { fetchImpl: fetchImpl(u => u === 'https://x.ts.net' + wk) })).http, 'https://x.ts.net');
  assert.deepEqual(urls, all.slice(0, 6));
  urls.length = 0;
  assert.equal((await discover.probe('x.ts.net', { fetchImpl: fetchImpl(u => u.includes(':8443')) })).http, 'https://x.ts.net:8443');
  assert.deepEqual(urls, all.slice(0, 7));
  urls.length = 0;
  assert.equal((await discover.probe('x.ts.net', { fetchImpl: fetchImpl(u => u.includes(':8004')) })).http, 'https://x.ts.net:8004');
  assert.deepEqual(urls, all.slice(0, 8));
  urls.length = 0;
  assert.equal(await discover.probe('x.ts.net', { fetchImpl: fetchImpl(u => u.startsWith('http:')) }), null);
  assert.deepEqual(urls, all);
  urls.length = 0; // el puerto configurado (TV_GATEWAY_PORT) sustituye al 8004
  await discover.probe('x.ts.net', { port: 9000, fetchImpl: fetchImpl(() => false) });
  assert.deepEqual(urls.map(u => u.replace(wk, '')), ['8444', '8445', '9443', '10443', '18443'].map(p => `https://x.ts.net:${p}`)
    .concat(['https://x.ts.net', 'https://x.ts.net:8443', 'https://x.ts.net:9000']));
});

test('probe de una IP de la tailnet sin esquema ni puerto prueba https:8004 y http:8004, como antes; una IP de la LAN, solo https', async () => {
  const urls = [];
  await discover.probe('100.64.0.7', { fetchImpl: async u => { urls.push(u); return { ok: false }; } });
  assert.deepEqual(urls, ['https://100.64.0.7:8004/.well-known/fogar-gateway', 'http://100.64.0.7:8004/.well-known/fogar-gateway']);
  urls.length = 0;
  await discover.probe('192.168.1.20', { fetchImpl: async u => { urls.push(u); return { ok: false }; } });
  assert.deepEqual(urls, ['https://192.168.1.20:8004/.well-known/fogar-gateway']);
});

test('probe en 127.0.0.1 y localhost solo prueba http', async () => {
  for (const host of ['127.0.0.1', 'localhost', '127.0.0.1:9000']) {
    const urls = [];
    const g = await discover.probe(host, { fetchImpl: async u => { urls.push(u); return wellKnown(); } });
    assert.equal(urls.length, 1);
    assert.ok(urls[0].startsWith('http://'), host);
    assert.ok(g.ws.startsWith('ws://'));
  }
});

test('probe con esquema explícito no prueba el otro', async () => {
  const urls = [];
  const fetchImpl = async u => { urls.push(u); return { ok: false }; };
  assert.equal(await discover.probe('http://green-house:8004', { fetchImpl }), null);
  assert.equal(await discover.probe('https://green-house:8004', { fetchImpl }), null);
  assert.deepEqual(urls, ['http://green-house:8004/.well-known/fogar-gateway', 'https://green-house:8004/.well-known/fogar-gateway']);
});

test('httpOf convierte ws en http y wss en https y quita la ruta', () => {
  assert.equal(discover.httpOf('ws://h:8004/ws/stream'), 'http://h:8004');
  assert.equal(discover.httpOf('wss://h:8004/ws/stream'), 'https://h:8004');
});

/** Conexión con un cliente falso que siempre conecta. */
function mkLink() {
  const store = createGatewayStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gwpair-')), 'gateway.json'));
  const made = [];
  const makeClient = o => { const c = { o, ensure: async () => true, on: () => () => {}, isReady: () => true, close() {} }; made.push(c); return c; };
  return { store, made, link: createGatewayLink({ store, agent: 'a', log: nolog, makeClient, makeEvents: () => ({ start() {}, stop() {}, on: () => () => {}, state: () => 'off', lastId: () => '' }) }) };
}

test('orden pair: comprueba que es un Fogar, canjea, guarda y conecta; la clave no vuelve al mando', async () => {
  const g = await fakeGw();
  const { store, made, link } = mkLink();
  const f = createGatewayFeature({ link, name: 'Salón', agent: 'salon', log: nolog });
  const run = m => f.commands[0].run({ t: 'gateway', ...m });
  try {
    assert.equal(f.commands[0].perm, 'admin');
    assert.equal((await run({ op: 'status' })).status, 'unpaired');
    assert.deepEqual(await run({ op: 'pair', host: g.host, code: '000000' }), { error: 'Código no válido o caducado' });
    const r = await run({ op: 'pair', host: g.host, code: '123456' });
    assert.deepEqual(r, { status: 'ok', name: 'green-house', host: '127.0.0.1', manual: false, events: 'off' });
    assert.ok(!JSON.stringify(r).includes('clave-secreta'));
    assert.deepEqual(store.load(), { url: `ws://${g.host}/ws/stream`, key: 'clave-secreta', name: 'green-house', manual: false, hold: false, installationId: store.installationId() });
    assert.equal(made.at(-1).o.key, 'clave-secreta');
    assert.equal((await run({ op: 'pair', host: g.host, code: '123456', typed: true })).manual, true, 'escrita a mano: manual');
    assert.match((await run({ op: 'pair', host: '127.0.0.1:1', code: '123456' })).error, /No encuentro Fogar/);
    assert.deepEqual(await run({ op: 'forget' }), { status: 'unpaired', name: '', host: '127.0.0.1', manual: true, events: 'off' });
  } finally { await g.stop(); }
});

test('la tele es siempre la misma: manda el mismo identificador al reintentar y tras olvidar la conexión; otra tele, otro', async () => {
  const g = await fakeGw();
  const { link, store } = mkLink(), other = mkLink();
  const pairAs = (l, code) => createGatewayFeature({ link: l, name: 'Salón', agent: '', log: nolog }).commands[0].run({ t: 'gateway', op: 'pair', host: g.host, code });
  try {
    await pairAs(link, '000000');
    await pairAs(link, '123456');
    link.forget();
    const r = await pairAs(link, '123456');
    await pairAs(other.link, '123456');
    const ids = g.got.map(j => j.installation_id);
    assert.match(ids[0], /^[0-9a-f]{64}$/);
    assert.deepEqual(ids.slice(0, 3), [ids[0], ids[0], ids[0]]);
    assert.notEqual(ids[3], ids[0]);
    assert.equal(createGatewayStore(store.file).installationId(), ids[0], 'también tras reiniciar');
    assert.ok(!JSON.stringify([r, link.info(), link.status()]).includes(ids[0]), 'no llega al mando');
  } finally { await g.stop(); }
});

test('orden local: sin gateway en este equipo no ejecuta fogar-gw', async () => {
  const { link } = mkLink();
  let ran = false;
  const f = createGatewayFeature({ link, name: 'Salón', agent: 'salon', log: nolog,
    discover: { ...discover, probe: async () => null }, pair: { ...pair, localCode: async () => { ran = true; return { code: '123456' }; } } });
  assert.deepEqual(await f.commands[0].run({ t: 'gateway', op: 'local' }), { error: 'No hay un gateway en este equipo' });
  assert.equal(ran, false);
});

test('orden local: saca el código con fogar-gw y lo canjea por la misma ruta', async () => {
  const g = await fakeGw();
  const { store, link } = mkLink();
  const f = createGatewayFeature({ link, name: 'Salón', agent: 'salon', log: nolog,
    discover: { ...discover, probe: h => discover.probe(h === '127.0.0.1' ? g.host : h) }, pair: { ...pair, localCode: async () => ({ code: '123456' }) } });
  try {
    assert.equal((await f.commands[0].run({ t: 'gateway', op: 'local' })).status, 'ok');
    assert.equal(store.load().key, 'clave-secreta');
    assert.equal(g.got[0].client_type, 'screen');
  } finally { await g.stop(); }
});

test('pairLocal concurrente con la orden local del mando canjea un solo código', async () => {
  const g = await fakeGw();
  const { link } = mkLink();
  let codes = 0;
  const f = createGatewayFeature({ link, name: 'Salón', agent: 'salon', log: nolog,
    discover: { ...discover, probe: h => discover.probe(h === '127.0.0.1' ? g.host : h) },
    pair: { ...pair, localCode: async () => { codes++; await new Promise(r => setTimeout(r, 30)); return { code: '123456' }; } } });
  try {
    const [a, b, c] = await Promise.all([f.pairLocal(), f.commands[0].run({ t: 'gateway', op: 'local' }), f.pairLocal()]);
    assert.equal(codes, 1);
    assert.equal(g.got.length, 1);
    assert.equal(a.status, 'ok'); assert.equal(b.status, 'ok'); assert.equal(c.status, 'ok');
  } finally { await g.stop(); }
});

'use strict';
// Canje de un código de admin (o del token maestro) y token del mando: el canje entrega siempre un dispositivo admin
// nuevo, y un token que llega en la URL no sustituye al que el móvil ya tenía guardado. Solo loopback, tokens falsos.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { start } = require('./helpers/server');

const sha = x => crypto.createHash('sha256').update(x).digest('hex');
const ADM = '0d'.repeat(16);   // token del dispositivo admin legítimo (guardado en su móvil)
const GST = '7e'.repeat(16);   // token de un invitado
const files = () => ({ 'devices.json': [
  { id: 'adm00001', name: 'Movil de Sito', role: 'admin', h: sha(ADM), created: Date.now(), seen: Date.now(), expires: null },
  { id: 'gst00001', name: 'Visita', role: 'guest', h: sha(GST), created: Date.now(), seen: Date.now(), expires: Date.now() + 3600e3 },
] });
const code = async s => (await (await s.api('/api/cmd', s.token, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ t: 'adminlink' }) })).json()).code;
const role = async (s, t) => (await (await s.post('/pair/me', { t })).json()).role;

const guestFiles = () => ({ 'devices.json': [{ id: 'g0000001', name: 'Invitado', role: 'guest', h: sha(GST), created: Date.now(), seen: Date.now(), expires: Date.now() + 3600e3 }] });
/** POST a mano (node:http), para poder poner Origin y Sec-Fetch-* como un navegador. */
function rawPost(s, p, body, headers) {
  return new Promise((ok, ko) => {
    const r = http.request({ host: '127.0.0.1', port: s.port, path: p, method: 'POST', headers: { 'Content-Length': Buffer.byteLength(body), ...headers } }, res => {
      let d = ''; res.on('data', c => { d += c; }); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: d }));
    });
    r.on('error', ko); r.end(body);
  });
}
/** Navegador mínimo: localStorage, location, history, document y un fetch que manda las rutas relativas al servidor real
 *  con un tarro de cookies (como hace el navegador con la cookie tvt). */
function browser(s) {
  const g = globalThis, names = ['localStorage', 'location', 'history', 'document', 'fetch'];
  const saved = names.map(n => [n, Object.getOwnPropertyDescriptor(g, n)]);
  const realFetch = g.fetch;
  const ls = new Map();
  const jar = { tvt: '' };
  const def = (k, v) => Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
  const stub = { textContent: '', className: '', hidden: false, classList: { add() {}, remove() {} }, setAttribute() {}, removeAttribute() {} };
  def('localStorage', { getItem: k => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, String(v)) });
  def('history', { replaceState() {} });
  def('document', { querySelector: () => stub, querySelectorAll: () => [], createElement: () => ({}), head: { appendChild() {} } });
  def('fetch', async (u, o = {}) => {
    if (typeof u !== 'string' || !u.startsWith('/')) return realFetch(u, o);
    const r = await realFetch(s.base + u, { ...o, headers: { ...(o.headers || {}), ...(jar.tvt ? { Cookie: 'tvt=' + jar.tvt } : {}) } });
    const m = /tvt=([a-f0-9]{32})/.exec(r.headers.get('set-cookie') || ''); if (m) jar.tvt = m[1];
    return r;
  });
  const go = href => { const u = new URL(href, 'https://mando.example'); def('location', { search: u.search, hash: u.hash, pathname: u.pathname }); };
  // document se queda (es inocuo): la píldora «Ya eres administrador» (pair.js:23) salta 600 ms después
  const restore = () => { for (const [n, d] of saved) { if (n === 'document') continue; if (d) Object.defineProperty(g, n, d); else delete g[n]; } };
  return { ls, jar, go, restore, stored: () => JSON.parse(ls.get('token') || '""') };
}
async function loadMando() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mando-'));
  fs.cpSync(path.join(__dirname, '..', 'remote', 'public', 'mando'), path.join(tmp, 'mando'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'package.json'), '{"type":"module"}');
  const store = await import(pathToFileURL(path.join(tmp, 'mando', 'core', 'store.js')).href);
  const pair = await import(pathToFileURL(path.join(tmp, 'mando', 'features', 'pair.js')).href);
  return { store, pair, tmp };
}
/** Abre el mando en `href` como lo hace app.js: initSession() y settle(). */
async function open(b, m, href) { b.go(href); m.store.initSession(); await m.pair.settle(); }

// ── servidor: /pair/admin
test('control: canjear un código de admin sin cur ni cookie crea un admin nuevo y el invitado sigue invitado', async () => {
  const s = await start({ files: files() });
  try {
    const r = await (await s.post('/pair/admin', { code: await code(s), name: 'Nuevo' })).json();
    assert.equal(r.role, 'admin');
    assert.notEqual(r.token, GST);
    assert.equal(await role(s, GST), 'guest');
  } finally { await s.stop(); }
});

test('un enlace de admin sin usar no debe valer si el aparato admin que lo creó ya no es admin', async () => {
  const s = await start({ files: files() });
  try {
    const a = await s.ws(ADM);
    await a.wait(m => m.t === 'me');
    const link = await a.rpc({ t: 'adminlink' });
    a.close();
    assert.ok(link.code, 'control: el admin crea el enlace: ' + JSON.stringify(link));
    const cmd = async body => (await s.api('/api/cmd', s.token, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
    assert.ok(!(await cmd({ t: 'revoke', dev: 'adm00001' })).error, 'control: se retira el móvil');
    const r = await s.post('/pair/admin', { code: link.code, name: 'Otro' });
    assert.equal(r.status, 403, 'el enlace del aparato retirado sigue dando un admin nuevo');
  } finally { await s.stop(); }
});

test('canjear un código de admin con el token de otro dispositivo en cur crea un admin nuevo y deja ese dispositivo como estaba', async () => {
  const s = await start({ files: files() });
  try {
    const r = await (await s.post('/pair/admin', { code: await code(s), name: 'Movil de Sito', cur: GST })).json();
    const viaCur = { returned: r.token === GST, role: await role(s, GST) };
    assert.notEqual(viaCur.role, 'admin', 'via cur: el token del invitado es ahora ' + JSON.stringify(viaCur));
  } finally { await s.stop(); }
});

test('canjear el token maestro con la cookie de otro dispositivo crea un admin nuevo y deja ese dispositivo como estaba', async () => {
  const s = await start({ files: files() });
  try {
    const r = await (await s.post('/pair/admin', { t: s.token, name: 'Movil de Sito' }, { Cookie: 'tvt=' + GST })).json();
    assert.notEqual(await role(s, GST), 'admin', 'maestro + cookie: respuesta ' + JSON.stringify({ role: r.role, sameToken: r.token === GST }));
  } finally { await s.stop(); }
});


// ── cadena completa: código real del cliente + servidor real
test('control: el móvil del admin abierto sin ?t= se queda con su token de admin', async () => {
  const s = await start({ files: files() });
  const b = browser(s);
  try {
    const m = await loadMando();
    b.ls.set('token', JSON.stringify(ADM)); b.ls.set('pname', JSON.stringify('Sito'));
    await open(b, m, '/');
    assert.equal(b.stored(), ADM);
    assert.equal(b.jar.tvt, ADM);
    fs.rmSync(m.tmp, { recursive: true, force: true });
  } finally { b.restore(); await s.stop(); }
});

test('un enlace /?t= con otro token no sustituye el token válido que el móvil ya tenía guardado', async () => {
  const s = await start({ files: files() });
  const b = browser(s);
  try {
    const m = await loadMando();
    b.ls.set('token', JSON.stringify(ADM)); b.ls.set('pname', JSON.stringify('Sito'));
    await open(b, m, '/?t=' + GST);
    const seen = { stored: b.stored() === GST ? 'GST' : b.stored() === ADM ? 'ADM' : b.stored(), cookie: b.jar.tvt === GST ? 'GST' : b.jar.tvt === ADM ? 'ADM' : b.jar.tvt };
    fs.rmSync(m.tmp, { recursive: true, force: true });
    assert.equal(b.stored(), ADM, 'token guardado tras el enlace: ' + JSON.stringify(seen));
  } finally { b.restore(); await s.stop(); }
});

test('control: un enlace /?t= con el token maestro en un móvil con un invitado guardado lo cambia por un admin propio', async () => {
  const s = await start({ files: guestFiles() });
  const b = browser(s);
  try {
    const m = await loadMando();
    b.ls.set('token', JSON.stringify(GST)); b.ls.set('pname', JSON.stringify('Sito'));
    await open(b, m, '/?t=' + s.token);
    const t = b.stored();
    fs.rmSync(m.tmp, { recursive: true, force: true });
    assert.ok(t && t !== GST && t !== s.token, 'el móvil se queda con un dispositivo propio, ni el invitado ni el maestro');
    assert.equal(await role(s, t), 'admin');
    assert.equal(await role(s, GST), 'guest');
  } finally { b.restore(); await s.stop(); }
});

test('tras un enlace /?t= con otro token, canjear #admin= en ese móvil no da admin a ese otro token', async () => {
  const s = await start({ files: files() });
  const b = browser(s);
  try {
    const m = await loadMando();
    b.ls.set('token', JSON.stringify(ADM)); b.ls.set('pname', JSON.stringify('Sito'));
    await open(b, m, '/?t=' + GST);                       // paso 1: el enlace del atacante
    assert.equal(await role(s, GST), 'guest');            // aún invitado
    await open(b, m, '/#admin=' + await code(s));         // paso 2: el admin abre su enlace de admin de un solo uso
    const after = { guestRole: await role(s, GST), stored: b.stored() === GST ? 'GST' : b.stored() === ADM ? 'ADM' : 'otro' };
    fs.rmSync(m.tmp, { recursive: true, force: true });
    assert.notEqual(after.guestRole, 'admin', 'tras el canje: ' + JSON.stringify(after));
  } finally { b.restore(); await s.stop(); }
});

test('control: /pair/me del propio mando (JSON, mismo origen) renueva la cookie', async () => {
  const s = await start({ files: guestFiles() });
  try {
    const r = await rawPost(s, '/pair/me', JSON.stringify({ t: GST }), { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${s.port}`, 'Sec-Fetch-Site': 'same-origin' });
    assert.equal(r.status, 200);
    assert.ok(String(r.headers['set-cookie'] || '').includes('tvt=' + GST));
  } finally { await s.stop(); }
});

test('/pair/me pedido desde otro sitio no fija la cookie del mando', async () => {
  const s = await start({ files: guestFiles() });
  try {
    const body = `{"t":"${GST}","x":"="}`;           // name={"t":"…","x":" value="}  →  JSON válido
    const r = await rawPost(s, '/pair/me', body, { 'Content-Type': 'text/plain;charset=UTF-8', Origin: 'https://otro-sitio.example', 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' });
    assert.ok(!String(r.headers['set-cookie'] || '').includes('tvt=' + GST), 'Set-Cookie: ' + r.headers['set-cookie']);
    assert.equal(r.status, 403, r.body);
  } finally { await s.stop(); }
});

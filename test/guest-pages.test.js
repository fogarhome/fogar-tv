'use strict';
// Lo que un invitado puede leer o abrir de la página de la tele y de Spotify.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { start } = require('./helpers/server');
const { startFakeCdp } = require('./helpers/fake-cdp');

const sha = x => crypto.createHash('sha256').update(x).digest('hex');
const GUEST_TOK = crypto.randomBytes(16).toString('hex');
const devices = () => [{ id: '9f8e7d6c', name: 'Movil invitado', role: 'guest', h: sha(GUEST_TOK), created: Date.now(), seen: Date.now(), expires: null }];

const MAIL = 'https://mail.google.com/mail/u/0/#inbox';
const ROW = 'Banco Ficticio - Tu clave de acceso es 715503 - no la compartas';
const ROW_HREF = 'https://mail.google.com/mail/u/0/#inbox/FMfcgzFICTICIO?ik=zzz';

function runClickable(expr, hits) {
  if (!expr.startsWith('(function clickable(')) return undefined;
  const el = {
    getAttribute: () => null, innerText: ROW, textContent: ROW, href: ROW_HREF,
    getBoundingClientRect: () => ({ x: 40, y: 300, width: 900, height: 40, top: 300, left: 40, bottom: 340, right: 940 }),
    click() { hits.push('click'); },
  };
  const ctx = {
    document: { querySelectorAll: () => [el] }, innerHeight: 1080, innerWidth: 1920,
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
  };
  return JSON.parse(JSON.stringify(vm.runInNewContext(expr, ctx, { timeout: 1000 })));
}

async function withMail(fn) {
  const hits = [];
  const cdp = await startFakeCdp({
    pages: [{ targetId: 'P1', type: 'page', url: MAIL, title: 'Recibidos (1) - dueno@example.invalid - Gmail' }],
    evaluate: expr => runClickable(expr, hits),
  });
  const s = await start({ cdpPort: cdp.port, files: { 'devices.json': devices() } });
  try {
    await cdp.waitFor(m => m.method === 'Target.attachToTarget', 8000);
    for (let i = 0; i < 60 && (await (await s.api('/api/state')).json()).url !== MAIL; i++) await new Promise(r => setTimeout(r, 100));
    assert.equal((await (await s.api('/api/state')).json()).url, MAIL, 'la tele falsa no llegó a tener Gmail delante');
    await fn(s, hits);
  } finally { await s.stop(); await cdp.close(); }
}
test('control 1: el admin lee los enlaces de la página (Chrome falso y clickable() real funcionan)', async () => {
  await withMail(async s => {
    const a = await s.ws(s.token);
    const r = await a.rpc({ t: 'links' });
    a.close();
    assert.ok(JSON.stringify(r).includes('715503'), JSON.stringify(r));
  });
});

test('links de un invitado debe no devolver el texto ni los enlaces de una página de cuenta (Gmail)', async () => {
  // (gateway/tools.js:121,156-159); la orden links del mando solo pide 'web'. Daño: lee el correo abierto del dueño.
  await withMail(async s => {
    const g = await s.ws(GUEST_TOK);
    assert.equal((await g.wait(m => m.t === 'me')).role, 'guest');
    const r = await g.rpc({ t: 'links' });
    g.close();
    const j = JSON.stringify(r);
    assert.ok(!j.includes('715503') && !j.includes('FMfcgzFICTICIO'), 'el invitado ha recibido el correo de la tele: ' + j);
  });
});

test('clicktext de un invitado debe no devolver el texto de una página de cuenta (Gmail)', async () => {
  // por el mando clicktext solo pide 'web'. Daño: oráculo por regex sobre el correo, su texto de vuelta y el clic que lo abre.
  await withMail(async (s, hits) => {
    const g = await s.ws(GUEST_TOK);
    await g.wait(m => m.t === 'me');
    const r = await g.rpc({ t: 'clicktext', text: 'clave de acceso' });
    g.close();
    const j = JSON.stringify(r);
    assert.ok(!j.includes('715503'), 'el invitado ha recibido el correo de la tele: ' + j + ' (clics en la página: ' + hits.length + ')');
  });
});

const MOCK = `'use strict';
const real = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  const u = String(url), m = (opts && opts.method) || 'GET';
  if (!u.startsWith('https://api.spotify.com/v1')) return real(url, opts);
  const p = u.slice('https://api.spotify.com/v1'.length);
  process.stderr.write('vvmock ' + m + ' ' + p + ' ' + (opts && opts.body ? opts.body : '') + '\\n');
  const j = o => new Response(JSON.stringify(o), { headers: { 'Content-Type': 'application/json' } });
  if (m === 'GET' && p === '/me') return j({ id: 'cuentaficticia' });
  if (m === 'GET' && p.startsWith('/me/player/devices')) return j({ devices: [{ id: 'd1', name: 'Tele', is_active: true, volume_percent: 30 }] });
  return new Response(null, { status: 204 });
};
`;

async function withSpotify(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vv-sp-'));
  const mock = path.join(dir, 'vvmock.js');
  fs.writeFileSync(mock, MOCK);
  const s = await start({
    files: { 'devices.json': devices(), 'spotify.json': { clientId: 'cid-falso', refresh: 'ref-falso', access: 'acc-falso', expires: Date.now() + 3600e3 } },
    env: { TV_SPOTIFY_DEVICE: 'Tele', NODE_OPTIONS: '--require ' + mock },
  });
  try {
    const g = await s.ws(GUEST_TOK);
    assert.equal((await g.wait(m => m.t === 'me')).role, 'guest');
    await fn(s, g);
    g.close();
  } finally { await s.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
}
const putPlay = (s, re) => s.logs().split('\n').some(l => l.startsWith('vvmock PUT /me/player/play') && re.test(l));

test('control 2: el invitado sin biblioteca no ve playlists pero sí pone una canción suelta (mock y orden funcionan)', async () => {
  await withSpotify(async (s, g) => {
    assert.match(String((await g.rpc({ t: 'spotify', a: 'playlists' })).error), /biblioteca de Spotify es privada/);
    await g.rpc({ t: 'spotify', a: 'uri', uri: 'spotify:track:4uLU6hMCjMI75M1A2tKUQC' });
    await new Promise(r => setTimeout(r, 200));
    assert.ok(putPlay(s, /spotify:track:4uLU6hMCjMI75M1A2tKUQC/), s.logs());
  });
});

test('spotify uri «liked» de un invitado sin biblioteca debe negarse (los «me gusta» del titular son privados)', async () => {
  // playlists/playlist/recent/like sin library y el agente da personal_data a liked/collection (tools.js:125-126); uri no.
  await withSpotify(async (s, g) => {
    const r = await g.rpc({ t: 'spotify', a: 'uri', uri: 'liked' });
    await new Promise(res => setTimeout(res, 200));
    const played = putPlay(s, /collection/);
    assert.ok(!played && /privad/.test(String(r && r.error)), 'el invitado ha puesto la biblioteca del titular: ' + JSON.stringify(r) + (played ? ' | PUT /me/player/play con context_uri de la colección' : ''));
  });
});

'use strict';
// Permisos de invitados y miembros por todos los caminos (mando, agente, API): lo que no tienen no les llega.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { start } = require('./helpers/server');
const { startFakeCdp } = require('./helpers/fake-cdp');
const { startFakeGateway } = require('./helpers/fake-gateway');
const createControl = require('../remote/src/features/control');
const { createCommands } = require('../remote/src/transport/commands');
const { createAudio } = require('../remote/src/tv/devices');
const { permSan } = require('../remote/src/auth/permissions');

const sha = x => crypto.createHash('sha256').update(x).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const NOW = Date.now();
const GUEST = crypto.randomBytes(16).toString('hex');           // token del invitado de prueba
const MAIL_URL = 'https://mail.google.com/mail/u/0/#inbox/FAKEmsgIdVerificador';
const MAIL_TITLE = 'Recibidos (7) - nadie.ficticio@ejemplo.test - Gmail';
const OAUTH_URL = 'https://app.ejemplo.test/vuelta#access_token=FAKE-OAUTH-VERIFICADOR&token_type=bearer';
const NOTE = 'Aviso ficticio del verificador: recoger a Leo a las 17:30';

const SPY = `'use strict';
const real = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  if (u.startsWith('http://127.0.0.1')) return real(url, opts);
  if (u === 'https://accounts.spotify.com/api/token') {
    const b = new URLSearchParams(String((opts && opts.body) || ''));
    process.stderr.write('vspy-token: ' + b.get('grant_type') + '\\n');
    if (b.get('grant_type') !== 'authorization_code') return new Response('{"error":"invalid_grant"}', { status: 400, headers: { 'Content-Type': 'application/json' } });
    return new Response(JSON.stringify({ access_token: 'A-AJENA', refresh_token: 'R-AJENA', expires_in: 3600, scope: 'user-read-playback-state' }), { headers: { 'Content-Type': 'application/json' } });
  }
  if (u.startsWith('https://api.spotify.com/')) return new Response('{"devices":[]}', { headers: { 'Content-Type': 'application/json' } });
  process.stderr.write('vspy-cortado: ' + u.split('?')[0] + '\\n');
  throw new Error('sin red en la prueba');
};
`;

// wpctl falso con la semántica de PipeWire que usa devices.js: «N%+» suma, «-l 1.0» topa en 100, y tarda 50 ms
const wpctl = volFile => `#!/bin/sh
F='${volFile}'
v=$(cat "$F" 2>/dev/null || echo 20)
case "$1" in
  get-volume)
    if [ "$v" -ge 100 ]; then echo "Volume: 1.00"; elif [ "$v" -lt 10 ]; then echo "Volume: 0.0$v"; else echo "Volume: 0.$v"; fi ;;
  set-volume)
    sleep 0.05
    a="$3"
    case "$a" in
      *%+) d=$(echo "$a" | tr -dc '0-9'); v=$((v + d)); [ "$v" -gt 100 ] && v=100 ;;
      *%-) d=$(echo "$a" | tr -dc '0-9'); v=$((v - d)); [ "$v" -lt 0 ] && v=0 ;;
      1.00) v=100 ;;
      0.*) t="\${a#0.}"; t="\${t#0}"; v=$((t + 0)) ;;
    esac
    echo "$v" > "$F" ;;
esac
exit 0
`;

let s, cdp, tmp, volFile;
const admin = async body => (await s.api('/api/cmd', s.token, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
const apiState = async () => (await s.api('/api/state')).json();

before(async () => {
  { const w = await start(); await w.stop(); }   // calentamiento: el primer arranque en frío puede tardar
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vinv-'));
  fs.writeFileSync(path.join(tmp, 'spy.js'), SPY);
  const bin = path.join(tmp, 'bin'); fs.mkdirSync(bin);
  volFile = path.join(tmp, 'vol'); fs.writeFileSync(volFile, '20\n');
  fs.writeFileSync(path.join(bin, 'wpctl'), wpctl(volFile), { mode: 0o755 });
  cdp = await startFakeCdp({ pages: [{ targetId: 'P1', type: 'page', url: MAIL_URL, title: MAIL_TITLE }] });
  s = await start({
    cdpPort: cdp.port,
    env: { TV_DEBUG: '1', NODE_OPTIONS: '--require ' + path.join(tmp, 'spy.js'), PATH: `${bin}:${process.env.PATH}` },
    files: {
      'devices.json': [{ id: 'c0ffee01', name: 'Invitado de prueba', role: 'guest', h: sha(GUEST), created: NOW, seen: NOW, expires: NOW + 12 * 3600e3 }],
      // el admin ha quitado «Abrir webs y apps» a invitados y les ha puesto el volumen máximo al 30 %
      'access.json': { guestHours: 24, guest: { web: false, volMax: 30 }, member: {} },
      'idle.json': { city: 'Pueblo Ficticio', lat: 41.987, lon: -2.345, tz: 'Europe/Madrid', bed: '23:10', wake: '06:40', perDay: true, week: { fri: { bed: '00:30', wake: '09:00' } } },
      'missed.json': [{ text: NOTE, at: NOW - 120_000, conversation: 'conv-ficticia' }],
      'spotify.json': { clientId: 'cliente-ficticio', refresh: 'R-DEL-DUENO', access: 'A-DEL-DUENO', expires: NOW + 3600e3, scope: 'user-read-playback-state' },
    },
  });
  await cdp.waitFor(m => m.method === 'Target.attachToTarget');
  for (let i = 0; i < 150; i++) { if ((await apiState()).url === MAIL_URL && (await apiState()).vol === 20) break; await sleep(40); }
});
after(async () => { if (s) await s.stop(); if (cdp) await cdp.close(); if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); });

test('control: el invitado entra por /ws, es invitado, sin «abrir webs», volumen máximo 30 y nav le da error', async () => {
  const g = await s.ws(GUEST);
  try {
    const me = await g.wait(m => m.t === 'me');
    assert.equal(me.role, 'guest');
    assert.equal(me.perms.web, false);
    assert.equal(me.perms.volMax, 30);
    assert.equal((await g.rpc({ t: 'nav', url: 'https://example.org/' })).error, 'Abrir webs no está permitido');
    assert.equal((await g.rpc({ t: 'click', x: 10, y: 10 })).error, 'Abrir webs no está permitido');
    const st = await apiState();
    assert.equal(st.url, MAIL_URL, 'el admin (API local) ve la URL completa: el Chrome falso está enganchado');
    assert.equal(st.vol, 20, 'el wpctl falso responde');
  } finally { g.close(); }
});

test('el estado que recibe un invitado al conectar debe venir sin el # ni el título de una página de correo', async () => {
  const g = await s.ws(GUEST);
  try {
    const st = await g.wait(m => m.t === 'state');
    assert.deepEqual({ fragmento: String(st.url).includes('#'), correoEnTitulo: String(st.title).includes('@') }, { fragmento: false, correoEnTitulo: false },
      'estado al invitado: ' + JSON.stringify({ url: st.url, title: st.title }));
  } finally { g.close(); }
});
test('el estado que se difunde a un invitado al cambiar de página no debe llevar tokens del #fragmento', async () => {
  const g = await s.ws(GUEST);
  try {
    await g.wait(m => m.t === 'state');
    cdp.event('Target.targetInfoChanged', { targetInfo: { targetId: 'P1', type: 'page', url: OAUTH_URL, title: 'Vuelta' } });
    const st = await g.wait(m => m.t === 'state' && String(m.url).startsWith('https://app.ejemplo.test/'), 4000);
    assert.ok(!String(st.url).includes('access_token'), 'difusión al invitado: ' + st.url);
  } finally { g.close(); }
});

// permiso, ni puntero). Barrera: perm 'web' que sí exige la orden click (clic por CDP). Daño: clic real del puntero X y
// teclas Tab/Enter/atrás sobre la web que haya, que es justo lo que el permiso quería impedir.
test('un invitado sin «abrir webs» debe quedarse sin el puntero X (líneas m/c/b de /ws)', async () => {
  const a = await s.ws(s.token);   // control: el puntero del admin sí llega (así se ve que el registro funciona)
  a.raw.send('m 3 4');
  await sleep(200);
  assert.ok(s.logs().includes('ptr m 3 4'), 'control: la línea del admin llega al puntero');
  a.close();
  const g = await s.ws(GUEST);
  try {
    await g.wait(m => m.t === 'me');
    for (const l of ['m 31 -7', 'c 1', 'b 3 1', 'b 3 0']) g.raw.send(l);
    await sleep(400);
    const got = s.logs().split('\n').filter(l => /^ptr (m 31 -7|c 1|b 3 [01])$/.test(l.trim()));
    assert.deepEqual(got, [], 'líneas del invitado sin «abrir webs» que llegaron al puntero X');
  } finally { g.close(); }
});
test('un invitado sin «abrir webs» no debe poder pulsar Enter ni ir atrás en la web de la tele', async () => {
  const g = await s.ws(GUEST);
  try {
    await g.wait(m => m.t === 'me');
    const keys0 = cdp.find('Input.dispatchKeyEvent').length, hist0 = cdp.find('Page.navigateToHistoryEntry').length;
    const rk = await g.rpc({ t: 'key', k: 'Enter' });
    const rb = await g.rpc({ t: 'back' });
    await sleep(200);
    const reached = { teclas: cdp.find('Input.dispatchKeyEvent').length - keys0, atras: cdp.find('Page.navigateToHistoryEntry').length - hist0 };
    assert.deepEqual(reached, { teclas: 0, atras: 0 }, 'llegó a Chrome (respuestas: ' + JSON.stringify({ rk, rb }) + ')');
  } finally { g.close(); }
});

// y al agente no admin se le quitan ubicación y horarios (IDLE_CFG, gateway/tools.js). Daño: dónde está la casa y cuándo duerme.
test('control: el admin ve la ubicación del reposo', async () => {
  const r = await admin({ t: 'idle', op: 'get' });
  assert.equal(r.cfg.lat, 41.987);
});
test('idle get de un invitado no debe darle la ubicación ni el horario de sueño de la casa', async () => {
  const g = await s.ws(GUEST);
  try {
    const r = await g.rpc({ t: 'idle', op: 'get' });
    const c = (r && r.cfg) || {};
    const leaked = Object.fromEntries(['city', 'lat', 'lon', 'tz', 'bed', 'wake', 'week'].filter(k => k in c).map(k => [k, c[k]]));
    assert.deepEqual(leaked, {}, 'el invitado recibe');
  } finally { g.close(); }
});

// queden fuera depende de la decisión de Sito). Barrera: el texto de los avisos solo para quien deba verlos. Daño: lee los
// avisos de la casa y, con «seen», los borra para todos (y en el gateway, ver el último caso).
test('un invitado no debe leer el texto de los avisos sin ver de la casa', async () => {
  const g = await s.ws(GUEST);
  try {
    const r = await g.rpc({ t: 'missed', op: 'list' });
    const texts = (r && Array.isArray(r.items) ? r.items : []).map(x => x.text);
    assert.deepEqual(texts, [], 'textos que recibe el invitado');
  } finally { g.close(); }
});
test('un invitado no debe poder dar por vistos (borrar) los avisos de la casa', async () => {
  assert.equal((await admin({ t: 'missed', op: 'list' })).items.length, 1, 'control: el admin ve 1 aviso antes');
  const g = await s.ws(GUEST);
  let r;
  try { r = await g.rpc({ t: 'missed', op: 'seen' }); } finally { g.close(); }
  const left = (await admin({ t: 'missed', op: 'list' })).items.length;
  assert.equal(left, 1, 'avisos que le quedan al admin tras el «seen» del invitado (respuesta al invitado: ' + JSON.stringify(r) + ')');
});

test('control: /spotify/login con un token falso da 401', async () => {
  const r = await s.get('/spotify/login?t=' + 'f'.repeat(32), { redirect: 'manual' });
  assert.equal(r.status, 401);
});
test('/spotify/login con el token de un invitado debe negarse y no dejar cambiar la cuenta de Spotify del dueño', async () => {
  const r = await s.get('/spotify/login?t=' + GUEST, { redirect: 'manual' });
  const loc = r.headers.get('location') || '';
  let refreshAfter = null;
  if (r.status === 302) {
    const st = new URL(loc).searchParams.get('state');
    await (await s.get('/spotify/callback?state=' + encodeURIComponent(st) + '&code=CODIGO-DE-OTRA-CUENTA')).text();
    refreshAfter = JSON.parse(fs.readFileSync(path.join(s.state, 'spotify.json'), 'utf8')).refresh;
  }
  assert.deepEqual({ negado: r.status === 401 || r.status === 403, refresh: refreshAfter }, { negado: true, refresh: null }, `login del invitado (${r.status}) y refresh guardado después`);
});

test('una ráfaga de «subir volumen» de un invitado por /ws no debe pasar de su volumen máximo (30 %)', async () => {
  const g = await s.ws(GUEST);
  try {
    await g.wait(m => m.t === 'me');
    for (let i = 0; i < 12; i++) g.raw.send(JSON.stringify({ t: 'vol', d: 'up' }));
    await sleep(2000);
  } finally { g.close(); }
  const v = Number(fs.readFileSync(volFile, 'utf8'));
  assert.ok(v <= 30, `volumen final tras la ráfaga: ${v} % (tope 30 %)`);
});
test('control: subiendo de una en una, el invitado se para en su volumen máximo', async () => {
  await admin({ t: 'volset', v: 20 });
  assert.equal(Number(fs.readFileSync(volFile, 'utf8')), 20);
  const g = await s.ws(GUEST);
  try {
    const rs = [];
    for (let i = 0; i < 4; i++) rs.push(await g.rpc({ t: 'vol', d: 'up' }));
    assert.equal(Number(fs.readFileSync(volFile, 'utf8')), 30);
    assert.match(String(rs[rs.length - 1].error), /Volumen máximo: 30/);
  } finally { g.close(); }
});
// la misma ráfaga sin servidor: control.js + commands.js + devices.createAudio reales; solo wpctl es un doble
test('una ráfaga de «subir volumen» con los módulos reales no debe pasar de volMax', async () => {
  let vol = 20;
  const exec = async args => {
    if (args[0] === 'get-volume') return `Volume: ${(vol / 100).toFixed(2)}\n`;
    if (args[0] === 'set-volume') {
      await sleep(30);
      const a = args[2], d = Number(a.replace(/\D/g, ''));
      if (a.endsWith('%+')) vol = Math.min(args.includes('-l') ? 100 : 150, vol + d);
      else if (a.endsWith('%-')) vol = Math.max(0, vol - d);
      else vol = Math.round(Number(a) * 100);
    }
    return '';
  };
  const audio = createAudio({ runtimeDir: os.tmpdir(), exec });
  const state = { vol: null, muted: false, url: '' };
  const control = createControl({ cdp: { call: async () => ({}) }, state, broadcast() {}, key: () => ({ ok: 1 }), audio, cfg: { HOME_URL: 'http://x/', SELF: 'http://x' }, leaveStage() {} });
  const P = { ...permSan({ volMax: 30 }), admin: false };
  const cmds = createCommands({ permsOf: () => P });
  cmds.register(control.commands);
  await control.volRead();
  assert.equal(state.vol, 20);
  const dev = { id: 'c0ffee01', role: 'guest' };
  await Promise.all(Array.from({ length: 12 }, () => cmds.dispatch({ t: 'vol', d: 'up' }, { dev })));
  await sleep(300);
  assert.ok(vol <= 30, `volumen final: ${vol} % (tope 30 %)`);
});

test('el «seen» de un invitado no debe marcar como vistos en el gateway los avisos guardados de la casa', async () => {
  const gw = await startFakeGateway();
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'vinv-bin-'));
  for (const c of ['adb', 'pw-dump', 'wpctl', 'fogar-gw']) fs.writeFileSync(path.join(bin, c), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'pw-cat'), '#!/bin/sh\ncat >/dev/null\n', { mode: 0o755 });
  const s2 = await start({
    env: { PATH: `${bin}:${process.env.PATH}`, TV_AUTOPAIR: '0', TV_ADB: '127.0.0.1:9', TV_INPUT: 'hdmi-test', TV_GATEWAY_URL: gw.url, TV_GATEWAY_KEY: `${gw.key}-tele` },
    files: { 'devices.json': [{ id: 'c0ffee02', name: 'Invitado 2', role: 'guest', h: sha(GUEST), created: NOW, seen: NOW, expires: NOW + 12 * 3600e3 }] },
  });
  try {
    const n = { id: 'nv1', automation_id: 'av1', kind: 'reminder', text: 'recordatorio ficticio del dueño', due_at: new Date().toISOString(), late: false, ring: false, ring_until: null, owner: 'home', conversation: null };
    gw.notices.push(n);
    let listed = null;
    for (let i = 0; i < 200 && !listed; i++) {
      gw.pushEvent({ type: 'notice', notice: n }, 30 + i);
      await sleep(50);
      const r = await (await s2.api('/api/cmd', s2.token, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ t: 'missed', op: 'list' }) })).json();
      if (r.items && r.items.some(x => x.id === 'nv1')) listed = r;
    }
    assert.ok(listed, 'control: el aviso guardado llegó a la tele');
    const g = await s2.ws(GUEST);
    let r;
    try { r = await g.rpc({ t: 'missed', op: 'seen' }); } finally { g.close(); }
    assert.deepEqual(gw.noticeCalls.filter(x => x.what === 'seen').map(x => x.id), [], 'avisos dados por vistos en el gateway por el invitado (respuesta: ' + JSON.stringify(r) + ')');
  } finally { await s2.stop(); await gw.stop(); fs.rmSync(bin, { recursive: true, force: true }); }
});

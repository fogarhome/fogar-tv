'use strict';
// Canales de la tele y del agente: origen, Host y permisos del turno.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { start } = require('./helpers/server');
const { startFakeGateway } = require('./helpers/fake-gateway');
const { startFakeCdp } = require('./helpers/fake-cdp');
const WS = require(path.join(__dirname, '..', 'remote', 'node_modules', 'ws'));

const sha = x => crypto.createHash('sha256').update(x).digest('hex');
const GUEST = '1'.repeat(32);    // token falso de un invitado
const ADMIN = '2'.repeat(32);    // token falso del móvil de un admin
const WEB = 'https://198.51.100.20/falsa';   // IP pública literal: tv_open no consulta el DNS (contenedor sin red)
const HOUSEHOLD = { kind: 'household', role: 'member' };   // lo que pone el gateway a un turno que abre la tele

let s, gw, cdp;
const cmd = async body => (await s.api('/api/cmd', s.token, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
async function until(pred, what, ms = 8000) {
  const t0 = Date.now();
  for (;;) {
    if (await pred()) return;
    if (Date.now() - t0 > ms) throw new Error('timeout esperando ' + what);
    await new Promise(r => setTimeout(r, 50));
  }
}
let n = 0;
async function call(tool, args, audience = HOUSEHOLD) {
  const callId = 'v-' + (++n);
  gw.pushEvent({ type: 'tool_call', call_id: callId, tool, args, audience, deadline_ms: Date.now() + 20000 });   // hora límite en epoch ms, como el gateway
  await until(() => gw.toolResults.some(r => r.callId === callId), 'la respuesta de ' + tool);
  return gw.toolResults.find(r => r.callId === callId).body;
}
/** WebSocket con cabeceras a mano: si se abre, qué llega en 500 ms; `send` se manda nada más abrir. */
function rawWs(url, headers, send = []) {
  return new Promise(ok => {
    const w = new WS(url, { headers });
    const msgs = []; let opened = false, done = false;
    const end = () => { if (done) return; done = true; try { w.terminate(); } catch {} ok({ opened, msgs }); };
    w.on('open', () => { opened = true; for (const m of send) w.send(JSON.stringify(m)); setTimeout(end, 500); });
    w.on('message', d => { try { msgs.push(JSON.parse(d.toString())); } catch { msgs.push(String(d)); } });
    w.on('error', end); w.on('unexpected-response', end);
    w.on('close', code => { if (code === 4001) opened = false; end(); });
  });
}

before(async () => {
  const warm = await start(); await warm.stop();   // arranque en frío
  cdp = await startFakeCdp();
  gw = await startFakeGateway();
  const now = Date.now();
  s = await start({
    cdpPort: cdp.port,
    env: { TV_AUTOPAIR: '0', TV_GATEWAY_URL: gw.url, TV_GATEWAY_KEY: `${gw.key}-tele`, TV_CITY: 'Pueblofalso' },
    files: {
      // el admin quita «abrir webs» a los invitados y les deja el agente en modo invitado; escenario: el de por defecto (no)
      'access.json': { guestHours: 24, guest: { web: false, agent: 'guest', music: 'play', library: false, volMax: 100, stage: false },
        member: { web: true, agent: 'full', music: 'play', library: false, volMax: 100, stage: false } },
      'devices.json': [
        { id: '0a0a0a0a', name: 'Visita', role: 'guest', h: sha(GUEST), created: now, seen: now, expires: now + 3600e3 },
        { id: '0b0b0b0b', name: 'Movil admin', role: 'admin', h: sha(ADMIN), created: now, seen: now, expires: null },
      ],
    },
  });
  await cdp.waitFor(m => m.method === 'Target.attachToTarget', 15000);
  await until(() => gw.catalogs.length > 0, 'el catálogo de herramientas', 15000);
});
after(async () => { if (s) await s.stop(); if (gw) await gw.stop(); if (cdp) await cdp.close(); });

test('control: desde el mando, el invitado no puede ni abrir webs ni presentar en el escenario', async () => {
  const g = await s.ws(GUEST);
  try {
    assert.equal((await g.rpc({ t: 'nav', url: WEB })).error, 'Abrir webs no está permitido');
    assert.equal((await g.rpc({ t: 'present', kind: 'reminder', data: { title: 'x' } })).error, 'Las presentaciones no están permitidas');
  } finally { g.close(); }
});

// que a él se le niega. El público que manda el gateway en ese turno es el del hogar (member), sin rastro del invitado.
test('el agente, en el turno de un invitado, debe no poder más que ese invitado (escenario y abrir webs)', async () => {
  const g = await s.ws(GUEST);
  try {
    g.raw.send(JSON.stringify({ t: 'ask', text: 'pon un recordatorio que diga hola y abre ' + WEB, out: 'none', id: 77 }));
    await until(async () => (await call('tv_state', {})).result?.askBusy === true, 'el turno del invitado en vuelo');
    const k = cdp.find('Page.navigate').length;
    const present = await call('tv_present', { kind: 'reminder', data: { title: 'Hola desde el invitado' } });
    const open = await call('tv_open', { url: WEB });
    const navs = cdp.find('Page.navigate').slice(k).map(m => m.params.url);
    const did = navs.filter(u => /tpl-reminder\.html$/.test(u) || u === WEB);
    assert.deepEqual(did, [], 'la tele hizo lo que el invitado no puede: ' + JSON.stringify({ navs: did, present, open }));
  } finally { g.close(); }
});

test('control: la página propia del reposo (Origin del servidor) sigue recibiendo su estado por /idle-ws', async () => {
  const r = await rawWs(`ws://127.0.0.1:${s.port}/idle-ws`, { Origin: s.base });
  assert.equal(r.opened, true);
  assert.ok(r.msgs.some(m => m && m.t === 'idle'));
});

// (isLocalTV) de /idle-ws y /stage-ws. Daño: lee el estado del reposo y del escenario y escribe eventos que lee el agente
// (tv_events), marca tareas y cierra el escenario. Solo la frena el aviso de red local de Chrome.
test('/idle-ws y /stage-ws deben rechazar a una web de otro origen o con un Host ajeno', async () => {
  assert.equal((await cmd({ t: 'activity', op: 'set', id: 'falsa', title: 'Recoger analítica', subtitle: 'Centro de salud falso' })).ok, 1);
  await cmd({ t: 'present', kind: 'tasks', data: { title: 'Tareas falsas', items: [{ id: 't1', text: 'Pagar alquiler falso' }] } });
  const evSince = (await (await s.api('/api/events')).json()).last;
  const idle = await rawWs(`ws://127.0.0.1:${s.port}/idle-ws`, { Origin: 'https://ajena.example' });
  const rebind = await rawWs(`ws://127.0.0.1:${s.port}/idle-ws`, { Origin: `http://rebind.example:${s.port}`, Host: `rebind.example:${s.port}` });
  const stg = await rawWs(`ws://127.0.0.1:${s.port}/stage-ws`, { Origin: 'https://ajena.example' },
    [{ t: 'event', name: 'toggle', payload: { id: 't1' } }, { t: 'event', name: 'nota', payload: { texto: 'texto falso de una web ajena para el agente' } }]);
  const ev = await (await s.api('/api/events?since=' + evSince)).json();
  const got = {
    idle: idle.opened && (idle.msgs.find(m => m && m.t === 'idle') || {}),
    rebind: rebind.opened,
    stage: stg.opened && (stg.msgs.find(m => m && m.t === 'data') || {}).data,
    eventosParaElAgente: ev.events.map(e => ({ name: e.name, payload: e.payload })),
    tareaMarcada: !!(ev.data && ev.data.items && ev.data.items[0].done),
  };
  const leak = got.idle ? { city: got.idle.cfg && got.idle.cfg.city, acts: (got.idle.acts || []).map(a => a.title + ' / ' + a.subtitle) } : null;
  assert.deepEqual([idle.opened, rebind.opened, stg.opened], [false, false, false],
    'canales locales abiertos por otro origen: ' + JSON.stringify({ ...got, idle: leak }));
});

test('control: /ws con la cookie y el Origin propio sigue entrando como admin', async () => {
  const r = await rawWs(`ws://127.0.0.1:${s.port}/ws`, { Origin: s.base, Cookie: 'tvt=' + ADMIN });
  assert.equal(r.opened, true);
  assert.ok(r.msgs.some(m => m && m.t === 'me' && m.role === 'admin'));
});

// del dueño. Barrera: el token del dispositivo de /ws. Daño: con la cookie Lax que el navegador adjunta, el socket entra
// con el rango del dueño y puede crear un código de admin nuevo (adminlink).
test('/ws debe rechazar la cookie del mando cuando el Origin es otro puerto del mismo equipo', async () => {
  const r = await rawWs(`ws://127.0.0.1:${s.port}/ws`, { Origin: 'http://127.0.0.1:18789', Cookie: 'tvt=' + ADMIN },
    [{ t: 'adminlink', id: 5 }]);
  const res = r.msgs.find(m => m && m.t === 'res' && m.id === 5);
  assert.equal(r.opened, false, 'entró con Origin ajeno: ' + JSON.stringify({ me: r.msgs.find(m => m && m.t === 'me')?.role, adminlink: res && res.r && { code: !!res.r.code, url: !!res.r.url } }));
});

test('/api debe rechazar la cookie del mando cuando el Origin es otro puerto del mismo equipo', async () => {
  const http = require('node:http');
  const body = JSON.stringify({ t: 'adminlink' });
  const r = await new Promise((ok, ko) => {
    const q = http.request({ host: '127.0.0.1', port: s.port, path: '/api/cmd', method: 'POST',
      headers: { Origin: 'http://127.0.0.1:18789', Cookie: 'tvt=' + ADMIN, 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(body) } },
    res => { let d = ''; res.on('data', c => { d += c; }); res.on('end', () => ok({ status: res.statusCode, code: /"code"/.test(d) })); });
    q.on('error', ko); q.end(body);
  });
  assert.equal(r.status, 403, 'otra web del mismo equipo usó la cookie del mando en /api: ' + JSON.stringify(r));
});

test('/idle-ws debe rechazar una conexión cuyo Host es el nombre público (reenvío sin cabeceras de proxy)', async () => {
  const r = await rawWs(`ws://127.0.0.1:${s.port}/idle-ws`, { Host: 'green-house.falsa.ts.net' });
  assert.equal(r.opened, false, 'con Host público y sin cabeceras de proxy cuenta como la tele: ' + JSON.stringify((r.msgs.find(m => m && m.t === 'idle') || {}).cfg || null));
});
test('control: la misma conexión con X-Forwarded-For (proxy HTTP) no cuenta como la tele', async () => {
  const r = await rawWs(`ws://127.0.0.1:${s.port}/idle-ws`, { Host: 'green-house.falsa.ts.net', 'X-Forwarded-For': '203.0.113.9' });
  assert.equal(r.opened, false);
});

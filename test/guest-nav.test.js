'use strict';
// A dónde puede llevar el Chrome de la tele quien no es admin.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { start } = require('./helpers/server');
const { startFakeCdp } = require('./helpers/fake-cdp');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// sin red: el DNS de los nombres públicos de la prueba lo contesta este doble (dentro del servidor)
const DNS = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dns-')), 'dns.js');
fs.writeFileSync(DNS, "const d = require('node:dns'); const real = d.promises.lookup; d.promises.lookup = (h, o) => (h === 'example.org' ? Promise.resolve([{ address: '93.184.215.14', family: 4 }]) : real(h, o));\n");

const INTERNET = { 'X-Forwarded-For': '203.0.113.77' };   // IP pública de documentación, tras el proxy
let s, cdp, guestTok;

before(async () => {
  const w = await start(); await w.stop();               // calentamiento (arranque en frío)
  cdp = await startFakeCdp();
  s = await start({ cdpPort: cdp.port, env: { NODE_OPTIONS: '--require ' + DNS } });
  await cdp.waitFor(m => m.method === 'Target.attachToTarget', 10000);
});
after(async () => { if (s) await s.stop(); if (cdp) await cdp.close(); });

test('preparación: se empareja un invitado con el código de la tele', async () => {
  const n = cdp.calls.length;
  const st = await (await s.post('/pair/start', { name: 'Visita' }, INTERNET)).json();
  assert.ok(st.pid, JSON.stringify(st));
  const ev = await cdp.waitFor(m => m.method === 'Runtime.evaluate' && /"code":"\d{4}"/.test(m.params.expression) && cdp.calls.indexOf(m) >= n);
  const code = /"code":"(\d{4})"/.exec(ev.params.expression)[1];
  const ok = await (await s.post('/pair/confirm', { pid: st.pid, code }, INTERNET)).json();
  assert.equal(ok.role, 'guest', JSON.stringify(ok));
  guestTok = ok.token;
});

test('control: el invitado sí abre una web pública (el test no falla por otra cosa)', async () => {
  const g = await s.ws(guestTok);
  const me = await g.wait(m => m.t === 'me');
  assert.equal(me.role, 'guest');
  assert.equal(me.perms.web, true, 'abrir webs va por defecto');
  const r = await g.rpc({ t: 'nav', url: 'https://example.org/' });
  assert.equal(r.ok, 1, JSON.stringify(r));
  await cdp.waitFor(m => m.method === 'Page.navigate' && m.params.url === 'https://example.org/');
  g.close();
});

test('un invitado no debe poder llevar el Chrome de la tele a 127.0.0.1, al CDP :9222 ni a la red de casa', async () => {
  const g = await s.ws(guestTok);
  await g.wait(m => m.t === 'me');
  const internas = ['http://127.0.0.1:9222/json/list', '127.0.0.1:18789', 'localhost:8004', 'http://[::1]:9222/',
    'http://2130706433:9222/', 'http://192.168.1.1/', 'http://10.0.0.2/admin', 'http://100.100.100.100/', 'http://169.254.169.254/'];
  const pasan = [];
  for (const url of internas) {
    const n = cdp.calls.length;
    const r = await g.rpc({ t: 'nav', url });
    await new Promise(res => setTimeout(res, 50));
    const navs = cdp.calls.slice(n).filter(m => m.method === 'Page.navigate').map(m => m.params.url);
    if (!r.error || navs.length) pasan.push(`${url} -> ${JSON.stringify(r)} Page.navigate=${JSON.stringify(navs)}`);
  }
  g.close();
  assert.deepEqual(pasan, [], 'el invitado navega el kiosco a direcciones internas:\n' + pasan.join('\n'));
});

const pagina = url => cdp.event('Target.targetInfoChanged', { targetInfo: { targetId: 'P1', type: 'page', url, title: 'Página' } });
const vueltaAlInicio = async (n, ms) => {
  await new Promise(res => setTimeout(res, ms));
  return cdp.calls.slice(n).filter(m => m.method === 'Page.navigate' && /\/idle\.html$/.test(m.params.url)).length > 0;
};

test('control: si quien llevó el navegador fue un admin, una página de casa se queda', async () => {
  const a = await s.ws(s.token);
  await a.wait(m => m.t === 'me');
  assert.equal((await a.rpc({ t: 'nav', url: 'https://example.org/' })).ok, 1);
  const n = cdp.calls.length;
  pagina('http://192.168.1.1/');
  assert.equal(await vueltaAlInicio(n, 400), false);
  a.close();
});

test('tras una orden de un invitado, la página a la que se llega no debe ser de casa (redirección o enlace)', async () => {
  const g = await s.ws(guestTok);
  await g.wait(m => m.t === 'me');
  assert.equal((await g.rpc({ t: 'nav', url: 'https://example.org/' })).ok, 1, 'control: la web pública se abre');
  const n = cdp.calls.length;
  pagina('http://127.0.0.1:9222/json/list');   // la web pública redirige a la tele misma
  assert.equal(await vueltaAlInicio(n, 1500), true, 'la tele se queda en una dirección interna tras la orden de un invitado');
  g.close();
});

test('después de que un invitado toque la tele, un gesto del admin no debe apagar la repasada de la página', async () => {
  const g = await s.ws(guestTok);
  await g.wait(m => m.t === 'me');
  assert.equal((await g.rpc({ t: 'nav', url: 'https://example.org/' })).ok, 1);
  const a = await s.ws(s.token);
  await a.wait(m => m.t === 'me');
  a.raw.send('m 3 4');                       // el admin mueve el puntero sobre la web que dejó el invitado
  await new Promise(res => setTimeout(res, 200));
  const n = cdp.calls.length;
  pagina('http://192.168.1.1/');             // la web reacciona al gesto y salta a la red de casa
  assert.equal(await vueltaAlInicio(n, 1500), true, 'la página de casa se queda tras el gesto del admin');
  a.close(); g.close();
});

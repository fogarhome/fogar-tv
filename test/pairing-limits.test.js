'use strict';
// Emparejar con el código de la tele: frenos, huecos y dónde se pinta el código.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { start } = require('./helpers/server');
const { startFakeCdp } = require('./helpers/fake-cdp');

const XFF = ip => ({ 'X-Forwarded-For': ip });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const WEB_AJENA = [{ targetId: 'P1', type: 'page', url: 'https://web-ajena.example/', title: 'Web ajena' }];

async function conTele(pages = WEB_AJENA) {
  const cdp = await startFakeCdp({ pages });
  const s = await start({ cdpPort: cdp.port });
  for (let i = 0; i < 100; i++) { // hasta 10 s a que la tele esté lista (pestaña enganchada)
    const r = await (await s.post('/pair/info', {}, XFF('192.0.2.200'))).json();
    if (r.tv) return { s, cdp };
    await sleep(100);
  }
  await s.stop(); await cdp.close();
  throw new Error('la tele falsa no quedó lista');
}
function ultimoPintado(cdp) {
  const c = cdp.find('Runtime.evaluate').filter(m => /__tvpair/.test(m.params.expression) && /"code":"\d{4}"/.test(m.params.expression)).pop();
  if (!c) throw new Error('la tele no pintó ningún código');
  return { call: c, code: /"code":"(\d{4})"/.exec(c.params.expression)[1] };
}
const otroCodigo = (code, k) => String((Number(code) + k) % 10000).padStart(4, '0');

test('control: con el código que pinta la tele se empareja como invitado, y la misma IP queda frenada tras 5 fallos', async () => {
  const { s, cdp } = await conTele();
  try {
    const st = await (await s.post('/pair/start', { name: 'Visita' }, XFF('192.0.2.10'))).json();
    assert.ok(st.pid, JSON.stringify(st));
    const { code } = ultimoPintado(cdp);
    const ok = await s.post('/pair/confirm', { pid: st.pid, code }, XFF('192.0.2.10'));
    const okb = await ok.json();
    assert.equal(ok.status, 200); assert.equal(okb.role, 'guest');
    for (let i = 0; i < 5; i++) assert.equal((await s.post('/pair/confirm', { pid: 'ffffffffffffffff', code: '0000' }, XFF('192.0.2.11'))).status, 403);
    assert.equal((await s.post('/pair/confirm', { pid: 'ffffffffffffffff', code: '0000' }, XFF('192.0.2.11'))).status, 429);
  } finally { await s.stop(); await cdp.close(); }
});

test('el código de 4 cifras debe quedar frenado tras 10 fallos seguidos repartidos entre varias IP', async () => {
  // con un tope solo por IP, repartiendo los intentos se prueban códigos sin límite y al acertar se obtiene un invitado.
  const { s, cdp } = await conTele();
  try {
    let fallos = 0;
    for (let i = 0; i < 4 && fallos < 10; i++) { // varias IP; cada una: un código nuevo y hasta 3 intentos malos (3 < 5: ninguna llega a bloquearse)
      const ip = `203.0.113.${30 + i}`;
      const st = await (await s.post('/pair/start', { name: 'Visita' }, XFF(ip))).json();
      assert.ok(st.pid, JSON.stringify(st));
      const { code } = ultimoPintado(cdp);
      for (let k = 1; k <= 3 && fallos < 10; k++) {
        const r = await s.post('/pair/confirm', { pid: st.pid, code: otroCodigo(code, k) }, XFF(ip));
        assert.equal(r.status, 403); fallos++;
      }
    }
    assert.equal(fallos, 10);
    // tras 10 fallos en unos segundos, otra IP más pide código y lo acierta (en la prueba, leído del Chrome falso)
    const st = await (await s.post('/pair/start', { name: 'Visita' }, XFF('203.0.113.40'))).json();
    const code = st.pid ? ultimoPintado(cdp).code : '0000';
    const r = await s.post('/pair/confirm', { pid: st.pid || 'x', code }, XFF('203.0.113.41'));
    const b = await r.text();
    assert.equal(r.status, 429, `tras ${fallos} fallos repartidos entre varias IP, la siguiente IP sigue probando y empareja: ${b.replace(/"token":"[a-f0-9]+"/, '"token":"…"')}`);
  } finally { await s.stop(); await cdp.close(); }
});

test('los fallos con una petición inventada no deben gastar el tope común del código', async () => {
  const { s, cdp } = await conTele();
  try {
    for (let i = 0; i < 12; i++) assert.equal((await s.post('/pair/confirm', { pid: 'ffffffffffffffff', code: '0000' }, XFF(`198.51.100.${120 + i}`))).status, 403);
    const st = await (await s.post('/pair/start', { name: 'Visita' }, XFF('198.51.100.140'))).json();
    assert.ok(st.pid, `quien está delante de la tele sigue pudiendo pedir código: ${JSON.stringify(st)}`);
    const r = await s.post('/pair/confirm', { pid: st.pid, code: ultimoPintado(cdp).code }, XFF('198.51.100.140'));
    assert.equal(r.status, 200);
  } finally { await s.stop(); await cdp.close(); }
});

test('el freno debe usar la IP que añade el proxy (la última de X-Forwarded-For), no la que manda el cliente delante', async () => {
  const s = await start();
  try {
    const A = '203.0.113.50';
    for (let i = 0; i < 5; i++) assert.equal((await s.post('/pair/confirm', { pid: 'ffffffffffffffff', code: '0000' }, XFF(A))).status, 403);
    assert.equal((await s.post('/pair/confirm', { pid: 'ffffffffffffffff', code: '0000' }, XFF(A))).status, 429, 'control: A bloqueada');
    const r = await s.post('/pair/confirm', { pid: 'ffffffffffffffff', code: '0000' }, XFF('198.51.100.77, ' + A));
    assert.equal(r.status, 429, 'con «otra, A» (A la añadiría el proxy al final) el servidor usa la de delante y deja seguir probando');
  } finally { await s.stop(); }
});

test('un /pair/start legítimo debe recibir código aunque una sola IP haya pedido cuatro', async () => {
  const { s, cdp } = await conTele();
  try {
    const ATK = '203.0.113.60';
    for (let i = 0; i < 4; i++) {
      if (i) await sleep(4100); // 4 s entre peticiones de la misma IP (access.js:151)
      const st = await (await s.post('/pair/start', { name: 'x' }, XFF(ATK))).json();
      assert.ok(st.pid, `control: la petición ${i + 1} de la misma IP recibe pid: ${JSON.stringify(st)}`);
    }
    const ask = await s.post('/pair/start', { name: 'Ana', mode: 'ask' }, XFF('192.0.2.51'));
    console.log('# legítimo en modo ask:', ask.status, await ask.text());
    const legit = await s.post('/pair/start', { name: 'Ana' }, XFF('192.0.2.50'));
    assert.equal(legit.status, 200, `respuesta al legítimo: ${await legit.text()}`);
  } finally { await s.stop(); await cdp.close(); }
});

function domMinimo() { // lo justo del DOM para ejecutar la expresión que manda la tele, como lo haría la página
  const el = tag => {
    const e = { tag, id: '', style: {}, children: [], parent: null, _t: '',
      set textContent(v) { this._t = String(v); this.children = []; },
      get textContent() { return this._t + this.children.map(c => c.textContent).join(''); },
      append(...cs) { for (const c of cs) { c.parent = this; this.children.push(c); } },
      appendChild(c) { this.append(c); return c; },
      remove() { if (this.parent) this.parent.children = this.parent.children.filter(x => x !== this); this.parent = null; },
      attachShadow() { return el('#shadow-root'); },   // cerrada: la página no llega a ella desde el elemento
      animate() {} };
    return e;
  };
  const root = el('html');
  const find = (n, id) => { if (n.id === id) return n; for (const c of n.children) { const h = find(c, id); if (h) return h; } return null; };
  return { fullscreenElement: null, documentElement: root, createElement: el, getElementById: id => find(root, id) };
}

test('la expresión que manda la tele, ejecutada por la web de delante, no debe dejarle un código con el que otra IP empareje', async () => {
  const { s, cdp } = await conTele();
  try {
    const st = await (await s.post('/pair/start', { name: 'Visita' }, XFF('203.0.113.70'))).json();
    assert.ok(st.pid, JSON.stringify(st));
    const { call } = ultimoPintado(cdp);
    const document = domMinimo();
    vm.runInNewContext(call.params.expression, { document });
    const visto = /(\d) (\d) (\d) (\d)/.exec((document.getElementById('__tvpair') || { textContent: '' }).textContent); // lo que lee el JS de la página
    let r = null;
    if (visto) r = await s.post('/pair/confirm', { pid: st.pid, code: visto.slice(1).join('') }, XFF('198.51.100.71'));
    assert.ok(!visto, `la web lee el código del DOM y empareja desde otra IP: ${r && r.status}`);
  } finally { await s.stop(); await cdp.close(); }
});

test('el código de emparejar no debe entregarse al mundo principal de una web ajena que está delante en la tele', async () => {
  // DOM y lo confirma desde fuera: invitado sin estar en casa.
  const { s, cdp } = await conTele();
  try {
    const st = await (await s.post('/pair/start', { name: 'Visita' }, XFF('203.0.113.80'))).json();
    assert.ok(st.pid, JSON.stringify(st));
    const { call, code } = ultimoPintado(cdp);
    const alMundoPrincipal = call.sessionId === 'S-P1' && call.params.contextId === undefined;
    assert.ok(!(alMundoPrincipal && call.params.expression.includes(code)),
      `el código ${code} va en claro por Runtime.evaluate a la sesión ${call.sessionId} (https://web-ajena.example/), sin contextId: mundo principal de la web ajena`);
  } finally { await s.stop(); await cdp.close(); }
});

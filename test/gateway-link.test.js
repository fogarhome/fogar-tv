'use strict';
// La conexión con el Fogar Gateway (remote/src/gateway/link.js y store.js) con un cliente falso: estados, clave rechazada,
// cambio de clave sin perder a los que escuchan y gateway.json.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createGatewayLink: createLink } = require(path.join(__dirname, '..', 'remote', 'src', 'gateway', 'link'));
// salvo que el test traiga el suyo, /events es un cliente inerte: ningún test abre una conexión de verdad
const inertEvents = () => ({ start() {}, stop() {}, on: () => () => {}, state: () => 'off', lastId: () => '' });
const createGatewayLink = (/** @type {any} */ o) => createLink({ makeEvents: inertEvents, ...o });
const { createGatewayStore } = require(path.join(__dirname, '..', 'remote', 'src', 'gateway', 'store'));

const nolog = { info() {}, warn() {} };
const tmpStore = () => createGatewayStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gwlink-')), 'gateway.json'));

/** Cliente falso: `next` decide qué hace el próximo ensure ('ok' | 'fail' | 'reject'). */
function fakes() {
  const made = [];
  const make = (/** @type {any} */ o) => {
    const subs = new Set();
    const c = { o, next: 'ok', ready: false, closed: false, sent: [], roles: [],
      emit: ev => { for (const fn of subs) fn(ev); },
      on: fn => { subs.add(fn); return () => subs.delete(fn); },
      async ensure() { if (c.next === 'reject') { c.emit({ type: 'rejected' }); return false; } c.ready = c.next === 'ok'; return c.ready; },
      isReady: () => c.ready, close() { c.closed = true; c.ready = false; },
      send(t, r) { c.sent.push(t); c.roles.push(r); }, audio() {}, end() {}, cancel() {} };
    made.push(c);
    return c;
  };
  return { made, make };
}

test('store: sanea gateway.json, guarda con 0600 y mezcla los cambios', () => {
  const s = tmpStore();
  assert.deepEqual(s.load(), { url: '', key: '', name: '', manual: false, hold: false, installationId: '' });
  s.save({ url: 'ws://gw:8004/ws/stream', key: 'k1', name: 'green-house' });
  assert.equal(fs.statSync(s.file).mode & 0o777, 0o600);
  assert.deepEqual(s.save({ key: '' }), { url: 'ws://gw:8004/ws/stream', key: '', name: 'green-house', manual: false, hold: false, installationId: '' });
  fs.writeFileSync(s.file, JSON.stringify({ url: 'http://no-ws', key: 3, manual: 'yes', hold: 'yes' }));
  assert.deepEqual(s.load(), { url: '', key: '', name: '', manual: false, hold: false, installationId: '' });
  fs.writeFileSync(s.file, JSON.stringify({ hold: true }));
  assert.equal(s.load().hold, true, 'hold solo vale si es true de verdad');
});

test('sin dirección o sin clave: unpaired, y todo se comporta como un gateway caído', async () => {
  const f = fakes();
  const l = createGatewayLink({ store: tmpStore(), envUrl: 'ws://gw/ws/stream', agent: 'a', log: nolog, makeClient: f.make });
  assert.equal(l.status().status, 'unpaired');
  assert.equal(f.made.length, 0);
  assert.equal(await l.ensure(), false);
  l.send('hola');
  assert.equal(l.isReady(), false);
});

test('screen.env manda sobre lo guardado; check pasa a ok y avisa del cambio', async () => {
  const s = tmpStore(); s.save({ url: 'ws://guardada/ws/stream', key: 'k1', name: 'gh' });
  const f = fakes(), seen = [];
  const l = createGatewayLink({ store: s, envUrl: 'ws://amano/ws/stream', agent: 'a', log: nolog, makeClient: f.make, onChange: x => seen.push(x.status) });
  assert.equal(f.made[0].o.url, 'ws://amano/ws/stream');
  assert.equal(f.made[0].o.key, 'k1');
  assert.equal(await l.check(), 'ok');
  assert.deepEqual(l.status(), { status: 'ok', name: 'gh' });
  assert.deepEqual(seen, ['ok']);
});

test('gateway que no responde: unreachable y la clave se conserva', async () => {
  const s = tmpStore(); s.save({ url: 'ws://gw/ws/stream', key: 'k1' });
  const f = fakes();
  const l = createGatewayLink({ store: s, agent: 'a', log: nolog, makeClient: f.make });
  f.made[0].next = 'fail';
  assert.equal(await l.ensure(), false);
  assert.equal(l.status().status, 'unreachable');
  assert.equal(s.load().key, 'k1');
  f.made[0].next = 'ok';
  assert.equal(await l.ensure(), true, 'la próxima vez vuelve a probar');
  assert.equal(l.status().status, 'ok');
});

test('clave rechazada: revoked, se borra la guardada y no se vuelve a intentar', async () => {
  const s = tmpStore(); s.save({ url: 'ws://gw/ws/stream', key: 'k1', name: 'gh' });
  const f = fakes();
  const l = createGatewayLink({ store: s, agent: 'a', log: nolog, makeClient: f.make });
  f.made[0].next = 'reject';
  assert.equal(await l.ensure(), false);
  assert.equal(l.status().status, 'revoked');
  assert.equal(s.load().key, '');
  assert.equal(s.load().url, 'ws://gw/ws/stream', 'la dirección se conserva');
  assert.equal(f.made[0].closed, true);
  assert.equal(await l.ensure(), false);
});

test('la clave de screen.env rechazada no se puede borrar, pero queda revoked', async () => {
  const s = tmpStore();
  const f = fakes();
  const l = createGatewayLink({ store: s, envUrl: 'ws://gw/ws/stream', envKey: 'vieja', agent: 'a', log: nolog, makeClient: f.make });
  f.made[0].next = 'reject';
  await l.ensure();
  assert.equal(l.status().status, 'revoked');
  assert.equal(fs.existsSync(s.file), false, 'no se escribe nada');
});

test('use(): cliente nuevo con la clave nueva, el viejo se cierra y los oyentes siguen enganchados', async () => {
  const s = tmpStore();
  const f = fakes(), got = [];
  const l = createGatewayLink({ store: s, agent: 'a', log: nolog, makeClient: f.make });
  l.on(ev => got.push(ev.type));
  assert.equal(await l.use({ url: 'ws://gw/ws/stream', key: 'k2', name: 'gh' }), 'ok');
  assert.equal(l.key(), 'k2');
  assert.deepEqual(s.load(), { url: 'ws://gw/ws/stream', key: 'k2', name: 'gh', manual: false, hold: false, installationId: '' });
  const first = f.made[0];
  first.emit({ type: 'token' });
  await l.use({ url: 'ws://otro/ws/stream', key: 'k3' });
  assert.equal(first.closed, true);
  first.emit({ type: 'token' });                           // el viejo ya no llega
  f.made[1].emit({ type: 'final' });
  assert.deepEqual(got, ['token', 'final']);
  l.send('hola');
  assert.deepEqual(f.made[1].sent, ['hola']);
  l.send('adiós', 'guest');                                // quién habla llega al cliente
  assert.deepEqual(f.made[1].roles, [undefined, 'guest']);
});

test('forget(): borra la clave, conserva la dirección escrita a mano y pasa a unpaired', async () => {
  const s = tmpStore(); s.save({ url: 'ws://gw/ws/stream', key: 'k1', name: 'gh', manual: true });
  const f = fakes();
  const l = createGatewayLink({ store: s, agent: 'a', log: nolog, makeClient: f.make });
  l.forget();
  assert.equal(l.status().status, 'unpaired');
  assert.equal(f.made[0].closed, true);
  assert.deepEqual(s.load(), { url: 'ws://gw/ws/stream', key: '', name: '', manual: true, hold: true, installationId: '' });
});

test('una sesión que se cierra tras estar lista (inactividad) no cambia el estado ni reconecta', async () => {
  const s = tmpStore(); s.save({ url: 'ws://gw/ws/stream', key: 'k1' });
  const f = fakes();
  const l = createGatewayLink({ store: s, agent: 'a', log: nolog, makeClient: f.make });
  await l.check();
  let calls = 0; const orig = f.made[0].ensure; f.made[0].ensure = async () => { calls++; return orig(); };
  f.made[0].ready = false;
  f.made[0].emit({ type: 'down' });
  await new Promise(r => setImmediate(r));
  assert.equal(l.status().status, 'ok');
  assert.equal(calls, 0, 'no reconecta solo');
});

test('el gateway no deja usar el agente: refused, la clave se conserva y se vuelve a probar al usarlo', async () => {
  const s = tmpStore(); s.save({ url: 'ws://gw/ws/stream', key: 'k1' });
  const f = fakes();
  const l = createGatewayLink({ store: s, agent: 'a', log: nolog, makeClient: f.make });
  f.made[0].ensure = async () => { f.made[0].emit({ type: 'refused', reason: "Agent 'a' not permitted for this client." }); return false; };
  assert.equal(await l.ensure(), false);
  assert.equal(l.status().status, 'refused');
  assert.equal(s.load().key, 'k1');
  f.made[0].ensure = async () => true;
  assert.equal(await l.ensure(), true);
  assert.equal(l.status().status, 'ok');
});

test('clave retirada con la sesión abierta (4200): revoked, se borra la guardada y no se vuelve a intentar', async () => {
  const s = tmpStore(); s.save({ url: 'ws://gw/ws/stream', key: 'k1', name: 'gh' });
  const f = fakes();
  const l = createGatewayLink({ store: s, agent: 'a', log: nolog, makeClient: f.make });
  assert.equal(await l.check(), 'ok');
  f.made[0].emit({ type: 'rejected' });
  f.made[0].emit({ type: 'down' });
  assert.equal(l.status().status, 'revoked');
  assert.equal(s.load().key, '');
  assert.equal(await l.ensure(), false);
  assert.equal(l.status().status, 'revoked');
});

test('incompatible: el estado cambia, ensure() da false y no crea otra conexión; check() y use() reconstruyen', async () => {
  const s = tmpStore(); s.save({ url: 'ws://gw/ws/stream', key: 'k1' });
  const f = fakes();
  const l = createGatewayLink({ store: s, agent: 'a', log: nolog, makeClient: f.make });
  f.made[0].ensure = async () => { f.made[0].emit({ type: 'incompatible' }); return false; };
  assert.equal(await l.ensure(), false);
  assert.equal(l.status().status, 'incompatible');
  assert.equal(s.load().key, 'k1', 'no borra la clave');
  assert.equal(await l.ensure(), false);
  assert.equal(f.made.length, 1);
  assert.equal(l.status().status, 'incompatible');
  assert.equal(await l.check(), 'ok', 'check() reconstruye el cliente');
  assert.equal(f.made.length, 2);
  f.made[1].ensure = async () => { f.made[1].emit({ type: 'incompatible' }); return false; };
  assert.equal(await l.ensure(), false);
  assert.equal(l.status().status, 'incompatible');
  await l.use({ url: 'ws://gw/ws/stream', key: 'k2' });
  assert.equal(f.made.length, 3);
  assert.equal(l.status().status, 'ok');
});

test('conversation() se reenvía al cliente; sin cliente da null', () => {
  const f = fakes();
  const l = createGatewayLink({ store: tmpStore(), agent: 'a', log: nolog, makeClient: f.make });
  assert.equal(l.conversation(), null);
  const s = tmpStore(); s.save({ url: 'ws://gw/ws/stream', key: 'k1' });
  const l2 = createGatewayLink({ store: s, agent: 'a', log: nolog, makeClient: f.make });
  f.made[0].conversation = () => 'c9';
  assert.equal(l2.conversation(), 'c9');
});

/** Cliente de /events falso: `st` es el estado que declara. */
function fakeEvents() {
  const made = [];
  const make = (/** @type {any} */ o) => {
    const subs = new Set();
    const c = { o, st: 'off', started: 0, stopped: 0,
      emit: ev => { for (const fn of [...subs]) fn(ev); },
      on: fn => { subs.add(fn); return () => subs.delete(fn); },
      start() { c.started++; c.st = 'ok'; }, stop() { c.stopped++; c.st = 'off'; },
      state: () => c.st, lastId: () => '' };
    made.push(c);
    return c;
  };
  return { made, make };
}
const withEvents = (/** @type {any} */ o) => {
  const f = fakes(), e = fakeEvents();
  const l = createGatewayLink({ agent: 'a', log: nolog, makeClient: f.make, makeEvents: e.make, ...o });
  return { f, e, l };
};
const paired = (url = 'ws://gw:8004/ws/stream', key = 'k1') => { const s = tmpStore(); s.save({ url, key, name: 'gh' }); return s; };

test('abre /events al tener clave (base derivada con httpOf) y lo cierra al forget()', () => {
  const { e, l } = withEvents({ store: paired() });
  assert.equal(e.made.length, 1);
  assert.equal(e.made[0].o.base, 'http://gw:8004');
  assert.equal(e.made[0].o.key, 'k1');
  assert.equal(e.made[0].started, 1);
  l.forget();
  assert.equal(e.made[0].stopped, 1);
  assert.equal(e.made.length, 1);
});

test('no abre /events sin clave ni en incompatible', async () => {
  const sin = withEvents({ store: tmpStore(), envUrl: 'ws://gw/ws/stream' });
  assert.equal(sin.e.made.length, 0);
  const { f, e, l } = withEvents({ store: paired() });
  f.made[0].ensure = async () => { f.made[0].emit({ type: 'incompatible' }); return false; };
  await l.ensure();
  assert.equal(l.status().status, 'incompatible');
  assert.equal(e.made[0].stopped, 1);
  assert.equal(l.info().events, 'off');
});

test('lo mantiene abierto en unreachable y en refused', async () => {
  const { f, e, l } = withEvents({ store: paired() });
  f.made[0].next = 'fail';
  await l.ensure();
  assert.equal(l.status().status, 'unreachable');
  assert.equal(e.made[0].stopped, 0);
  f.made[0].ensure = async () => { f.made[0].emit({ type: 'refused', reason: 'x' }); return false; };
  await l.ensure();
  assert.equal(l.status().status, 'refused');
  assert.equal(e.made[0].stopped, 0);
  assert.equal(e.made.length, 1);
});

test('reconecta con la clave nueva tras use()', async () => {
  const { e, l } = withEvents({ store: paired() });
  await l.use({ url: 'wss://otro:8004/ws/stream', key: 'k2' });
  assert.equal(e.made[0].stopped, 1);
  assert.equal(e.made.length, 2);
  assert.equal(e.made[1].o.key, 'k2');
  assert.equal(e.made[1].o.base, 'https://otro:8004');
  assert.equal(e.made[1].started, 1);
});

test('rejected de /events → revoked y la clave guardada se borra (Review Focus 5)', () => {
  const s = paired();
  const { e, l } = withEvents({ store: s });
  e.made[0].emit({ type: 'rejected' });
  assert.equal(l.status().status, 'revoked');
  assert.equal(s.load().key, '');
  assert.equal(e.made[0].stopped, 1);
  assert.equal(e.made.length, 1, 'no se reabre en bucle');
});

test('rejected de /events con la clave de screen.env: revoked sin tocar lo guardado', () => {
  const s = tmpStore();
  const { e, l } = withEvents({ store: s, envUrl: 'ws://gw/ws/stream', envKey: 'ke' });
  assert.equal(e.made[0].o.key, 'ke');
  e.made[0].emit({ type: 'rejected' });
  assert.equal(l.status().status, 'revoked');
  assert.equal(e.made[0].stopped, 1);
});

test('refused de /events → refused, y el cliente (ya parado) se suelta sin abrir otro', () => {
  const { e, l } = withEvents({ store: paired() });
  e.made[0].emit({ type: 'refused', reason: 'missing_scope' });
  assert.equal(l.status().status, 'refused');
  assert.equal(e.made[0].stopped, 1);
  assert.equal(e.made.length, 1);
});

test('info().events refleja el estado del cliente de eventos y no cambia el estado del enlace', () => {
  const { e, l } = withEvents({ store: paired() });
  assert.equal(l.info().events, 'ok');
  e.made[0].st = 'reconnecting';
  assert.equal(l.info().events, 'reconnecting');
  assert.equal(l.status().status, 'checking');
  assert.deepEqual(Object.keys(l.status()), ['status', 'name']);
});

test('onEvents entrega los eventos y su baja funciona', () => {
  const { e, l } = withEvents({ store: paired() });
  const got = [];
  const off = l.onEvents(ev => got.push(ev.type));
  e.made[0].emit({ type: 'turn_start' });
  off();
  e.made[0].emit({ type: 'token' });
  assert.deepEqual(got, ['turn_start']);
  const l2 = withEvents({ store: paired() });
  const got2 = [];
  l2.l.onEvents(ev => got2.push(ev.type));
  l2.l.forget(); l2.l.use({ url: 'ws://gw/ws/stream', key: 'k9' });
  l2.e.made[1].emit({ type: 'resync' });
  assert.deepEqual(got2, ['resync'], 'los oyentes sobreviven a la reconstrucción');
});

test('refused de /events: se suelta el cliente muerto sin reabrirlo en seguida; el siguiente cambio de estado abre uno nuevo (I7)', async () => {
  const { f, e, l } = withEvents({ store: paired() });
  assert.equal(await l.ensure(), true);
  assert.equal(l.status().status, 'ok');
  e.made[0].st = 'off';                                    // el cliente real se para solo tras el 403
  e.made[0].emit({ type: 'refused', reason: 'missing_scope' });
  assert.equal(l.status().status, 'refused');
  assert.equal(e.made.length, 1, 'sin reabrir en el acto (nada de bucle caliente)');
  assert.equal(l.info().events, 'off');
  f.made[0].next = 'ok';
  assert.equal(await l.ensure(), true);                    // el WebSocket vuelve a ok
  assert.equal(l.status().status, 'ok');
  assert.equal(e.made.length, 2, 'con el estado de vuelta en ok se abre un /events nuevo');
  assert.equal(e.made[1].started, 1);
  assert.equal(l.info().events, 'ok');
});

test('un cliente de /events que se para solo (stopped) se suelta y el siguiente cambio de estado abre otro (I7)', async () => {
  const { f, e, l } = withEvents({ store: paired() });
  e.made[0].st = 'off';
  e.made[0].emit({ type: 'stopped' });
  assert.equal(e.made.length, 1);
  assert.equal(l.info().events, 'off');
  f.made[0].next = 'ok';
  await l.ensure();
  assert.equal(e.made.length, 2);
});

const { createAutoPair } = require(path.join(__dirname, '..', 'remote', 'src', 'gateway', 'autopair'));
/** Emparejado automático sobre un enlace de verdad: pairLocal falso que «empareja» con link.use(). */
function autoOver(l) {
  const calls = { n: 0 };
  const pairLocal = async () => { calls.n++; await l.use({ url: 'ws://127.0.0.1:8004/ws/stream', key: 'k-nueva', name: 'gh' }); return l.info(); };
  return { ap: createAutoPair({ link: l, pairLocal, log: { info() {}, warn() {} } }), calls };
}

test('forget() deja la tele en espera (hold): tras reiniciar, el emparejado automático no vuelve a emparejar (I2)', async () => {
  const s = paired();
  const f = fakes();
  createGatewayLink({ store: s, agent: 'a', log: nolog, makeClient: f.make }).forget();
  assert.equal(s.load().hold, true);
  const l2 = createGatewayLink({ store: s, agent: 'a', log: nolog, makeClient: f.make });   // «reinicio»
  assert.equal(l2.status().status, 'unpaired');
  assert.equal(l2.held(), true);
  const { ap, calls } = autoOver(l2);
  assert.equal(await ap.once(), 'skipped');
  assert.equal(calls.n, 0);
});

test('clave rechazada (onRejected) → hold, y se conserva al reiniciar (I2)', async () => {
  const s = paired();
  const f = fakes();
  const l = createGatewayLink({ store: s, agent: 'a', log: nolog, makeClient: f.make });
  f.made[0].next = 'reject';
  await l.ensure();
  assert.equal(l.status().status, 'revoked');
  assert.equal(s.load().hold, true);
  const l2 = createGatewayLink({ store: s, agent: 'a', log: nolog, makeClient: f.make });
  assert.equal(l2.status().status, 'unpaired');
  const { ap, calls } = autoOver(l2);
  assert.equal(await ap.once(), 'skipped');
  assert.equal(calls.n, 0);
});

test('use() (emparejar a mano) quita el hold aunque estuviera puesto (I2)', async () => {
  const s = paired();
  const f = fakes();
  const l = createGatewayLink({ store: s, agent: 'a', log: nolog, makeClient: f.make });
  l.forget();
  assert.equal(l.held(), true);
  assert.equal(await l.use({ url: 'ws://gw/ws/stream', key: 'k2', name: 'gh' }), 'ok');
  assert.equal(l.held(), false);
  assert.equal(s.load().hold, false);
});

test('sin gateway.json no hay hold y el emparejado automático empareja (I2)', async () => {
  const s = tmpStore();
  const f = fakes();
  const l = createGatewayLink({ store: s, agent: 'a', log: nolog, makeClient: f.make });
  assert.equal(l.held(), false);
  const { ap, calls } = autoOver(l);
  assert.equal(await ap.once(), 'paired');
  assert.equal(calls.n, 1);
  assert.equal(s.load().key, 'k-nueva');
});

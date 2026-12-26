'use strict';
// Temporizadores y avisos guardados del gateway (remote/src/features/saved.js) con un gateway, un reposo y una cola falsos.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const createSaved = require(path.join(__dirname, '..', '..', 'remote', 'src', 'features', 'saved'));

const NOW = Date.parse('2026-12-26T18:00:00Z');
const iso = s => new Date(NOW + s * 1000).toISOString().replace('.000', '');
const json = (j, status = 200) => new Response(JSON.stringify(j), { status, headers: { 'content-type': 'application/json' } });
const tick = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
const timer = (id, inS, o = {}) => ({ id, kind: 'timer', text: 'pasta', next_at: iso(inS), duration_s: 600, ...o });
const notice = (id, o = {}) => ({ id, automation_id: 'a1', kind: 'timer', text: 'pasta', due_at: iso(0), late: false, ring: true, conversation: null, ...o });

function make(t, { automations = [], notices = [], route = null } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const g = { automations, notices, now: iso(0), key: 'k', reads: 0, calls: [], route };
  const said = [], closed = [], logs = [];
  let timers = [], clock = NOW, emit = () => {};
  const saved = createSaved({
    link: { onEvents: fn => { emit = fn; return () => {}; }, key: () => g.key,
      request: async (p, o = {}) => {
        const r = g.route && await g.route(p, o);
        if (r) return r;
        if (p === '/automations') { g.reads++; return json({ now: g.now, automations: g.automations }); }
        if (p === '/notices') return json({ now: g.now, notices: g.notices });
        g.calls.push([p, o.method, o.body]); return json({});
      } },
    idle: { setTimers: l => { timers = l; } }, notices: { say: n => said.push(n), close: id => closed.push(id) },
    log: { info: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')) }, now: () => clock,
  });
  return { saved, g, said, closed, logs, timers: () => timers, set: s => { clock = NOW + s * 1000; }, emit: async ev => { emit(ev); await tick(); } };
}
const ready = { type: 'ready', fresh: true };

test('lee al conectar, tras resync y con automations_changed; no en la reapertura normal de /events', async t => {
  const m = make(t, { automations: [timer('a1', 300), { id: 'r', kind: 'reminder', text: 'x', next_at: iso(60) }] });
  await m.emit(ready);
  assert.deepEqual(m.timers().map(x => [x.id, x.title, x.endsAt, x.duration, x.done]), [['a1', 'pasta', NOW + 300_000, 600_000, false]]);
  await m.emit({ type: 'ready', fresh: false }); assert.equal(m.g.reads, 1);
  await m.emit({ type: 'resync' }); await m.emit({ type: 'automations_changed' }); assert.equal(m.g.reads, 3);
});

test('la cuenta va con el reloj del gateway y otra lectura no la mueve', async t => {
  const m = make(t, { automations: [timer('a1', 300)] });
  m.g.now = iso(-40);                                     // el gateway va 40 s por detrás de la tele
  await m.emit(ready);
  assert.equal(m.timers()[0].endsAt, NOW + 340_000);
  m.g.now = iso(-41);
  await m.emit({ type: 'automations_changed' });
  assert.equal(m.timers()[0].endsAt, NOW + 340_000);
});

test('a cero espera a su aviso; con él acaba y se dice; cancelado se va sin decir nada', async t => {
  const m = make(t, { automations: [timer('a1', 10), timer('a2', 500)] });
  await m.emit(ready);
  m.set(10); m.g.automations = [];                        // a1 saltó; a2 se canceló
  await m.emit({ type: 'automations_changed' });
  assert.deepEqual(m.timers().map(x => [x.id, x.done]), [['a1', false]]);
  await m.emit({ type: 'notice', notice: notice('n1') });
  assert.deepEqual(m.timers().map(x => [x.id, x.done]), [['a1', true]]);
  assert.deepEqual(m.said.map(x => [x.id, x.text, x.timer, x.silent]), [['n1', 'Temporizador terminado: pasta', true, false]]);
  assert.equal(m.saved.count(), 1);
  t.mock.timers.tick(90_000);
  assert.deepEqual(m.timers(), []);
  assert.equal(m.saved.count(), 1, 'dicho no es atendido');
});

test('a cero y sin aviso (cancelado en el último segundo) se quita solo, sin celebrarlo', async t => {
  const m = make(t, { automations: [timer('a1', 10)] });
  await m.emit(ready);
  m.set(10); m.g.automations = [];
  await m.emit({ type: 'automations_changed' });
  t.mock.timers.tick(15_000);
  assert.deepEqual([m.timers(), m.said], [[], []]);
});

test('un aviso se dice una vez aunque llegue por los dos caminos; el de otro aparato, en silencio', async t => {
  const m = make(t, { notices: [notice('n1')] });
  await m.emit(ready);
  await m.emit({ type: 'notice', notice: notice('n1') });
  await m.emit({ type: 'resync' });
  assert.equal(m.said.length, 1);
  m.g.notices.push(notice('n2'));
  await m.emit({ type: 'notice', notice: notice('n2', { ring: false }) });
  assert.equal(m.said[1].silent, true);
});

test('al arrancar, un recordatorio de ayer no se dice: solo queda en la lista', async t => {
  const m = make(t, { notices: [notice('n1', { kind: 'reminder', due_at: iso(-86_400), late: false })] });
  await m.emit(ready);
  assert.deepEqual([m.said.length, m.saved.count()], [0, 1]);
});

test('atendido en otro aparato: se calla y sale de la lista; uno desconocido no molesta', async t => {
  const m = make(t);
  await m.emit({ type: 'notice', notice: notice('n1') });
  await m.emit({ type: 'notice_seen', id: 'n1' });
  await m.emit({ type: 'notice_seen', id: 'nadie' });
  assert.equal(m.saved.count(), 0);
  assert.ok(m.closed.includes('n1'));
});

test('un evento durante la lectura la repite: lo leído ya era viejo', async t => {
  let release = () => {}, held = true;
  const m = make(t, { notices: [], route: p => (p === '/notices' && held ? new Promise(r => { release = () => r(json({ now: iso(0), notices: [] })); }) : null) });
  await m.emit(ready);
  m.g.notices = [notice('n1')];
  await m.emit({ type: 'notice', notice: notice('n1') });
  held = false; release(); await tick();
  assert.equal(m.saved.count(), 1, 'la lista vieja no lo borró');
  assert.equal(m.said.length, 1);
});

test('hecho y posponer: 404 y 409 notice_seen valen; otro fallo lo deja pendiente', async t => {
  const m = make(t);
  const put = id => m.emit({ type: 'notice', notice: notice(id) });
  await put('n1'); await put('n2'); await put('n3');
  assert.equal(await m.saved.snooze('n1'), true);
  assert.deepEqual(m.g.calls, [['/notices/n1/snooze', 'POST', { in_s: 600, request_id: 'tele-n1' }]]);
  m.g.route = () => json({ detail: 'notice_seen' }, 409);
  assert.equal(await m.saved.seen('n2'), true);
  m.g.route = () => json({ detail: 'automations_limit' }, 409);
  assert.equal(await m.saved.snooze('n3'), false);
  assert.deepEqual(m.saved.list().map(x => x.id), ['n3']);
});

test('la voz viene del gateway; si no hay, dos tonos', async t => {
  const m = make(t);
  await m.emit({ type: 'notice', notice: notice('n1') });
  const all = async () => { const l = []; for await (const c of m.said[0].voice()) l.push(c); return Buffer.concat(l); };
  m.g.route = () => new Response(Buffer.from([1, 2, 3, 4]));
  assert.deepEqual([...await all()], [1, 2, 3, 4]);
  m.g.route = () => json({ detail: 'tts_unavailable' }, 503);
  assert.equal((await all()).length, 28_800);
});

test('un gateway anterior (404 o la web en HTML) no da nada ni insiste; un fallo de red sí se reintenta', async t => {
  for (const r of [() => json({}, 404), () => new Response('<html>', { headers: { 'content-type': 'text/html' } })]) {
    const m = make(t, { route: r }); await m.emit(ready);
    assert.deepEqual([m.timers(), m.saved.count(), m.logs], [[], 0, []]);
    t.mock.timers.reset();
  }
  const m = make(t, { automations: [timer('a1', 300)], route: () => { throw new Error('sin red'); } });
  await m.emit(ready);
  m.g.route = null;
  t.mock.timers.tick(30_000); await tick();
  assert.equal(m.timers().length, 1);
});

test('olvidar el gateway lo quita todo; el texto nunca va al registro', async t => {
  const m = make(t, { automations: [timer('a1', 300)], notices: [notice('n1', { text: 'secreto' })] });
  await m.emit(ready);
  m.g.route = () => { throw new Error('sin red'); };
  await m.saved.seen('n1');
  m.g.key = ''; m.saved.clear();
  assert.deepEqual([m.timers(), m.saved.count()], [[], 0]);
  assert.ok(m.logs.length && !m.logs.join().includes('secreto'));
});

test('atendido, «¡Tiempo!» se va; el aviso para el reloj de los 15 s', async t => {
  const m = make(t, { automations: [timer('a1', 10)] });
  await m.emit(ready);
  m.set(10); m.g.automations = [];
  await m.emit({ type: 'automations_changed' });
  await m.emit({ type: 'notice', notice: notice('n1') });
  t.mock.timers.tick(20_000);
  assert.equal(m.timers()[0].done, true);
  await m.saved.seen('n1');
  assert.deepEqual(m.timers(), []);
});

test('los tokens de un turno no repiten la lectura', async t => {
  let release = () => {};
  const m = make(t, { route: p => (p === '/notices' ? new Promise(r => { release = () => r(json({ now: iso(0), notices: [] })); }) : null) });
  await m.emit(ready);
  await m.emit({ type: 'token', turnId: 't', text: 'x' });
  release(); await tick();
  assert.equal(m.g.reads, 1);
});

test('otro gateway que no los da, o sin permiso: lo del anterior se quita', async t => {
  for (const change of [async m => { m.g.key = 'k2'; m.g.route = () => json({}, 404); await m.emit(ready); }, m => m.emit({ type: 'refused' })]) {
    const m = make(t, { automations: [timer('a1', 300)], notices: [notice('n1')] });
    await m.emit(ready);
    await change(m);
    assert.deepEqual([m.timers(), m.saved.count()], [[], 0]);
    t.mock.timers.reset();
  }
});

test('la voz que no empieza en 10 s se cambia por los dos tonos', async t => {
  const m = make(t);
  await m.emit({ type: 'notice', notice: notice('n1') });
  m.g.route = () => new Promise(() => {});
  const first = m.said[0].voice().next();
  await tick(); t.mock.timers.tick(10_000);
  assert.equal((await first).value.length, 28_800);
});

test('una entrada mala no estropea las demás, y un JSON roto no lleva su texto al registro', async t => {
  const m = make(t, { automations: [null, { id: 'x', kind: 'timer', next_at: 'ayer' }, timer('a1', 300)], notices: [{}, notice('n1')] });
  await m.emit(ready);
  await m.emit({ type: 'notice', notice: { id: 'roto' } });
  assert.deepEqual([m.timers().map(x => x.id), m.saved.count()], [['a1'], 1]);
  m.g.route = () => new Response('{"text":secreto', { headers: { 'content-type': 'application/json' } });
  await m.emit({ type: 'resync' });
  assert.ok(m.logs.length && !m.logs.join().includes('secreto'));
});

test('lo viejo que es un aviso se mide con el reloj del gateway, y el que llega tarde lo dice', async t => {
  const m = make(t, { notices: [notice('n1'), notice('n2', { kind: 'reminder', text: 'llamar', late: true })] });
  m.set(12 * 60);                                         // la tele va 12 minutos por delante
  await m.emit(ready);
  assert.deepEqual(m.said.map(x => x.text), ['Temporizador terminado: pasta', 'Llega tarde: llamar']);
});

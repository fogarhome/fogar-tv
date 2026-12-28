'use strict';
// Avisos sin ver (remote/src/features/missed.js): guardados en el estado, 5 últimos, 24 h, solo cuentas fuera del texto.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const createMissed = require(path.join(__dirname, '..', '..', 'remote', 'src', 'features', 'missed'));
const { createJsonStore } = require(path.join(__dirname, '..', '..', 'remote', 'src', 'core', 'json-store'));

const tmpStore = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'missed-'));
  return createJsonStore(path.join(dir, 'missed.json'), { fallback: [] });
};
const mem = () => { let v = []; return { load: () => v, save: x => { v = x; } }; };

test('missed: guarda como mucho 5 y conserva los más recientes', () => {
  let T = 1000;
  const m = createMissed({ store: mem(), now: () => T });
  for (let i = 1; i <= 7; i++) { T += 10; m.add({ text: 'aviso ' + i, conversation: 'c' }); }
  assert.equal(m.count(), 5);
  assert.deepEqual(m.list().map(x => x.text), ['aviso 7', 'aviso 6', 'aviso 5', 'aviso 4', 'aviso 3']);
  assert.deepEqual(Object.keys(m.list()[0]).sort(), ['at', 'conversation', 'text']);
});

test('missed: caduca a las 24 h (reloj inyectado)', () => {
  let T = 5e9;
  const m = createMissed({ store: mem(), now: () => T });
  m.add({ text: 'viejo', conversation: 'c' });
  T += 23 * 3600e3; m.add({ text: 'nuevo', conversation: 'c' });
  assert.equal(m.count(), 2);
  T += 2 * 3600e3; // el viejo ya tiene 25 h
  assert.deepEqual(m.list().map(x => x.text), ['nuevo']);
  assert.equal(m.count(), 1);
  T += 23 * 3600e3;
  assert.equal(m.count(), 0);
});

test('missed: recorta el texto a 2000', () => {
  const m = createMissed({ store: mem(), now: () => 1 });
  m.add({ text: 'x'.repeat(5000), conversation: 'c' });
  assert.equal(m.list()[0].text.length, 2000);
});

test('missed: sobrevive a un reinicio (mismo fichero)', () => {
  const store = tmpStore();
  const a = createMissed({ store, now: () => 100 });
  a.add({ text: 'sigue ahí', conversation: 'conv-1' });
  const b = createMissed({ store, now: () => 200 });
  assert.deepEqual(b.list(), [{ text: 'sigue ahí', at: 100, conversation: 'conv-1' }]);
});

test('missed: seen() vacía y avisa', () => {
  let n = 0;
  const m = createMissed({ store: mem(), now: () => 1, onChange: () => n++ });
  m.add({ text: 'a', conversation: 'c' });
  assert.equal(n, 1, 'add avisa');
  m.seen();
  assert.equal(n, 2, 'seen avisa');
  assert.equal(m.count(), 0);
  assert.deepEqual(m.list(), []);
});

test('missed: el fichero queda con 0600', () => {
  const store = tmpStore();
  const m = createMissed({ store, now: () => 1 });
  m.add({ text: 'a', conversation: 'c' });
  assert.equal(fs.statSync(store.file).mode & 0o777, 0o600);
});

test('missed: la orden missed lista y marca vista con permiso agent, y no es para invitados', async () => {
  const m = createMissed({ store: mem(), now: () => 1 });
  m.add({ text: 'a', conversation: 'c' });
  const cmd = m.commands.find(c => c.t === 'missed');
  assert.equal(typeof cmd.perm, 'function');
  assert.equal(cmd.perm({}, { agent: 'full' }, { dev: { role: 'member' } }), null);
  assert.ok(cmd.perm({}, { agent: 'off' }, { dev: { role: 'member' } }));
  assert.ok(cmd.perm({}, { agent: 'full' }, { dev: { role: 'guest' } }));
  assert.ok(cmd.perm({}, { agent: 'full' }, { dev: null, asker: { role: 'guest' } }), 'el agente en el turno de un invitado');
  assert.equal((await cmd.run({ op: 'list' })).items.length, 1);
  assert.deepEqual(await cmd.run({ op: 'seen' }), { ok: 1 });
  assert.equal(m.count(), 0);
});

test('missed: un disco que falla no tira add ni seen, avisa y no loguea el texto', () => {
  let n = 0; const logs = [];
  const store = { load: () => [], save() { throw new Error('EROFS: read-only'); } };
  const m = createMissed({ store, now: () => 1, onChange: () => n++, log: { warn: s => logs.push(String(s)), info: s => logs.push(String(s)) } });
  assert.doesNotThrow(() => m.add({ text: 'SECRETO-DEL-HOGAR', conversation: 'c' }));
  assert.equal(m.list().length, 1);
  assert.equal(n, 1);
  assert.ok(logs.length > 0);
  assert.ok(!logs.join('').includes('SECRETO-DEL-HOGAR'));
  assert.doesNotThrow(() => m.seen());
  assert.equal(m.list().length, 0);
  assert.equal(n, 2);
  assert.ok(!logs.join('').includes('SECRETO-DEL-HOGAR'));
});

test('missed: lo leído del disco se sanea (tipos, texto, fechas, 5 últimos) y nunca tira', () => {
  const NOW = 1e12;
  const from = raw => createMissed({ store: { load: () => raw, save() {} }, now: () => NOW });
  for (const raw of [null, undefined, 'x', 7, { a: 1 }, [null, 3, 'x', {}]]) {
    const m = from(raw);
    assert.equal(m.count(), 0);
    assert.deepEqual(m.list(), []);
    assert.doesNotThrow(() => m.add({ text: 'a', conversation: 'c' }));
  }
  const bad = from([{ at: NOW }, { text: 'sin at' }, { text: 'nan', at: NaN }, { text: 'inf', at: Infinity }, { text: 'str', at: '5' }]);
  assert.equal(bad.count(), 0);
  assert.equal(from([{ text: 'futuro', at: NOW + 3600e3, conversation: 'c' }]).count(), 0, 'fecha futura: fuera');
  assert.equal(from([{ text: 'ok', at: NOW + 1000, conversation: 'c' }]).count(), 1, 'un poco de adelanto se tolera');
  assert.equal(from([{ text: 'x'.repeat(5000), at: NOW, conversation: 'c' }]).list()[0].text.length, 2000);
  assert.equal(from([{ text: 'a', at: NOW, conversation: 42 }, { text: 'b', at: NOW - 1 }]).list().every(x => x.conversation === ''), true);
  const many = Array.from({ length: 8 }, (_, i) => ({ text: 't' + i, at: NOW - 100 + i, conversation: 'c' }));
  assert.deepEqual(from(many).list().map(x => x.text), ['t7', 't6', 't5', 't4', 't3']);
});

test('missed: la lista junta los guardados del gateway; done y snooze van a él; seen solo marca los que se veían', async () => {
  const calls = [];
  let ok = true;
  const saved = { list: () => [{ id: 'n1', text: 'Pasta', at: 50 }, { id: 'n2', text: 'Llamar', at: 5 }],
    seen: async id => { calls.push(['seen', id]); return ok; }, snooze: async id => { calls.push(['snooze', id]); return ok; } };
  const m = createMissed({ store: mem(), now: () => 10, saved: () => saved });
  m.add({ text: 'del agente', conversation: 'c' });
  const run = o => m.commands.find(c => c.t === 'missed').run(o, {});
  assert.deepEqual((await run({ op: 'list' })).items.map(x => x.text), ['Pasta', 'del agente', 'Llamar']);
  assert.deepEqual(await run({ op: 'done', notice: 'n1' }), { ok: 1 });
  assert.deepEqual(await run({ op: 'snooze', notice: 'n2' }), { ok: 1 });
  assert.deepEqual(await run({ op: 'done', notice: '../otra' }), { ok: 1 }, 'uno que no está no llega al gateway');
  assert.deepEqual(calls, [['seen', 'n1'], ['snooze', 'n2']]);
  ok = false;
  assert.ok((await run({ op: 'seen', ids: ['n2'] })).error);
  assert.deepEqual(calls.at(-1), ['seen', 'n2']);
  assert.equal(m.count(), 0);
});

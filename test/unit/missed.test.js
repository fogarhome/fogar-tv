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

test('missed: la orden missed lista y marca vista con permiso agent', async () => {
  const m = createMissed({ store: mem(), now: () => 1 });
  m.add({ text: 'a', conversation: 'c' });
  const cmd = m.commands.find(c => c.t === 'missed');
  assert.equal(cmd.perm, 'agent');
  assert.equal((await cmd.run({ op: 'list' })).items.length, 1);
  assert.deepEqual(await cmd.run({ op: 'seen' }), { ok: 1 });
  assert.equal(m.count(), 0);
});

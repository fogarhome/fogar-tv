'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSseParser } = require('../../remote/src/gateway/sse');

/** Parser que apunta lo que sale. */
function nuevo() {
  /** @type {any[]} */ const eventos = [];
  /** @type {number[]} */ const retries = [];
  const p = createSseParser({ onEvent: e => eventos.push(e), onRetry: ms => retries.push(ms) });
  return { p, eventos, retries };
}

test('un evento completo', () => {
  const { p, eventos } = nuevo();
  p.push('id: 7\nevent: token\ndata: {"a":1}\n\n');
  assert.deepEqual(eventos, [{ id: '7', event: 'token', data: '{"a":1}' }]);
});

test('sin id ni event: id null y tipo message', () => {
  const { p, eventos } = nuevo();
  p.push('data: hola\n\n');
  assert.deepEqual(eventos, [{ id: null, event: 'message', data: 'hola' }]);
  assert.equal(p.lastId(), null);
});

test('trozos partidos por la mitad de una línea', () => {
  const { p, eventos } = nuevo();
  for (const t of ['id: 1', '2\neve', 'nt: tur', 'n\ndat', 'a: ho', 'la\n', '\n']) p.push(t);
  assert.deepEqual(eventos, [{ id: '12', event: 'turn', data: 'hola' }]);
});

test('\\r\\n y \\r como fin de línea', () => {
  const { p, eventos } = nuevo();
  p.push('data: a\r\n\r\ndata: b\r\rdata: c\n\n');
  assert.deepEqual(eventos.map(e => e.data), ['a', 'b', 'c']);
  // \r\n partido entre dos trozos: no cuenta como dos líneas (no inventa un evento vacío).
  const o = nuevo();
  o.p.push('data: x\r'); o.p.push('\ndata: y\r'); o.p.push('\n\r'); o.p.push('\n');
  assert.deepEqual(o.eventos.map(e => e.data), ['x\ny']);
});

test('comentarios : ping y retry:', () => {
  const { p, eventos, retries } = nuevo();
  p.push(': ping\n\nretry: 3000\nretry: abc\nretry: 12x\n: otro\n\n');
  assert.deepEqual(eventos, []);
  assert.deepEqual(retries, [3000]);
  p.push(':c\ndata: z\n\n');
  assert.deepEqual(eventos, [{ id: null, event: 'message', data: 'z' }]);
});

test('data de varias líneas', () => {
  const { p, eventos } = nuevo();
  p.push('data: uno\ndata:dos\ndata\ndata:  cuatro\n\n');
  assert.equal(eventos[0].data, 'uno\ndos\n\n cuatro');
});

test('id persiste en lastId() y en los eventos siguientes sin id', () => {
  const { p, eventos } = nuevo();
  p.push('id: 5\ndata: a\n\n');
  p.push('data: b\n\n');
  p.push('id: 6\n\n');
  assert.equal(p.lastId(), '6');
  p.push('data: c\n\n');
  assert.deepEqual(eventos.map(e => e.id), ['5', '5', '6']);
});

test('el tipo no se arrastra entre eventos; sin data no se emite; campos desconocidos se ignoran', () => {
  const { p, eventos } = nuevo();
  p.push('event: a\n\nfoo: bar\ndata: 1\n\nevent: b\ndata: 2\n\ndata: 3\n\n');
  assert.deepEqual(eventos.map(e => [e.event, e.data]), [['message', '1'], ['b', '2'], ['message', '3']]);
});

test('un BOM al principio se ignora', () => {
  const { p, eventos } = nuevo();
  p.push(Buffer.from('﻿data: a\n\n'));
  assert.deepEqual(eventos.map(e => e.data), ['a']);
});

test('un carácter UTF-8 de varios bytes partido entre dos Buffers sale entero', () => {
  const { p, eventos } = nuevo();
  for (const b of Buffer.from('data: ¿ñ?\n\n')) p.push(Buffer.from([b]));
  assert.deepEqual(eventos.map(e => e.data), ['¿ñ?']);
  // También con Uint8Array (lo que entrega fetch).
  const o = nuevo();
  for (const b of new TextEncoder().encode('data: ¿ñ?\n\n')) o.p.push(new Uint8Array([b]));
  assert.deepEqual(o.eventos.map(e => e.data), ['¿ñ?']);
});

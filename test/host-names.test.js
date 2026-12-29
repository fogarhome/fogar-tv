'use strict';
// El mando responde a los nombres de casa (IP, nombre sin dominio, .local, .lan, la tailnet…) y a su dirección pública;
// un nombre de internet que apunta a una IP de casa no llega.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { start } = require('./helpers/server');

function raw(port, text) {
  return new Promise(res => {
    const c = net.connect(port, '127.0.0.1'); let out = '';
    c.on('data', d => { out += d; }); c.on('close', () => res(out)); c.on('error', () => res(out));
    c.write(text); setTimeout(() => c.destroy(), 1500);
  });
}
const get = (port, host) => raw(port, `GET /index.html HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);

test('control: el mando responde por IP, por nombre de casa y por la tailnet', async () => {
  const s = await start();
  try {
    for (const h of [`127.0.0.1:${s.port}`, 'green-house', 'green-house.local', 'tele.lan', 'green-house.falsa.ts.net', '192.168.1.20:8787', '[fd00::5]:8787']) {
      assert.match(await get(s.port, h), /^HTTP\/1\.1 200/, h);
    }
  } finally { await s.stop(); }
});

test('una petición con un nombre de internet (DNS que apunta a casa) no debe llegar al mando ni a su WebSocket', async () => {
  const s = await start();
  try {
    assert.doesNotMatch(await get(s.port, `rebind.example:${s.port}`), /^HTTP\/1\.1 200/, 'HTTP con Host ajeno');
    const up = await raw(s.port, `GET /ws?t=${s.token} HTTP/1.1\r\nHost: rebind.example:${s.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    assert.doesNotMatch(up, /101 Switching/, 'WebSocket con Host ajeno');
  } finally { await s.stop(); }
});

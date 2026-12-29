'use strict';
// Antes de decidir si un aviso habla, el servidor mira qué hay puesto en la tele de verdad, también sin ningún mando
// conectado (cuando nadie sondea la página): servidor de verdad, Chrome falso (test/helpers/fake-cdp.js) cuya página tiene
// un vídeo que suena o en pausa, y Gateway falso con /events. Sin TV_ADB (Fogar TV se da por delante).
// Aislado de esta máquina: TV_AUTOPAIR=0, gateway en un puerto propio, su propio estado, y en el PATH un pw-cat, pw-dump,
// wpctl y fogar-gw falsos delante de los de verdad (ni PipeWire ni el gateway reales).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { start } = require('./helpers/server');
const { startFakeGateway } = require('./helpers/fake-gateway');
const { startFakeCdp } = require('./helpers/fake-cdp');

let s, gw, cdp, bin, video = -1, probes = 0;

before(async () => {
  gw = await startFakeGateway();
  // la lectura de la página (PAGE_PROBE): [media, scrollY, scrollHeight, innerHeight, reproducción]
  cdp = await startFakeCdp({ evaluate: e => (String(e).includes('scrollingElement') ? (probes++, [video, 0, 720, 720, null]) : undefined) });
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'tvc-bin-'));
  for (const cmd of ['pw-dump', 'wpctl', 'fogar-gw']) fs.writeFileSync(path.join(bin, cmd), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'pw-cat'), '#!/bin/sh\ncat >/dev/null\n', { mode: 0o755 });
  s = await start({ cdpPort: cdp.port, env: {
    PATH: `${bin}:${process.env.PATH}`, TV_AUTOPAIR: '0', TV_GATEWAY_URL: gw.url, TV_GATEWAY_KEY: `${gw.key}-tele`,
  } });
  await cdp.waitFor(m => m.method === 'Target.attachToTarget');
});
after(async () => { await s.stop(); await gw.stop(); await cdp.close(); fs.rmSync(bin, { recursive: true, force: true }); });

async function until(pred, what, ms = 8000) {
  const t0 = Date.now();
  for (;;) {
    if (await pred()) return;
    if (Date.now() - t0 > ms) throw new Error('timeout esperando ' + what + '\n' + s.logs().slice(-2000));
    await new Promise(r => setTimeout(r, 50));
  }
}
let seq = 0;
function push(id) {
  gw.pushEvent({ type: 'turn_start', turn_id: id, conversation: 'conv-1', origin: 'push', by: null }, ++seq);
  gw.pushEvent({ type: 'token', turn_id: id, conversation: 'conv-1', text: 'Ha llegado el paquete' }, ++seq);
  gw.pushEvent({ type: 'audio', turn_id: id, conversation: 'conv-1', data: Buffer.alloc(480, 1).toString('base64') });
  gw.pushEvent({ type: 'turn_end', turn_id: id, conversation: 'conv-1', reason: 'complete' }, ++seq);
}

test('sin mando conectado: con un vídeo sonando el aviso sale solo en tarjeta; en pausa, habla', async () => {
  await until(() => gw.eventReqs.length > 0, 'que la tele abra /events');
  assert.equal((await (await s.api('/api/state', s.token)).json()).media, -1, 'nadie ha sondeado la página: el servidor no sabe del vídeo');
  video = 1;                                   // empieza un vídeo en la tele, sin mando que lo vea
  const before = probes;
  push('p1');
  await until(() => /avisos: aviso p1 → (\S+)/.test(s.logs()), 'la decisión de p1');
  assert.equal(s.logs().match(/avisos: aviso p1 → (\S+)/)[1], 'card', 'no habla encima del vídeo');
  assert.ok(probes > before, 'ha leído la página antes de decidir');
  video = 0;                                   // en pausa
  push('p2');
  await until(() => /avisos: aviso p2 → (\S+)/.test(s.logs()), 'la decisión de p2');
  assert.equal(s.logs().match(/avisos: aviso p2 → (\S+)/)[1], 'speak');
});

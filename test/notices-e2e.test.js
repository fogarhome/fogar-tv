'use strict';
// Un aviso de punta a punta por el servidor de verdad: Gateway falso (protocolo 5, con /events) y la tele con TV_ADB que no
// se puede leer (adb falso que siempre falla). El aviso que llega por /events no se puede enseñar, así que va a «sin ver»:
// el estado público (lo ve cualquier mando) lleva `unseen: true` y NUNCA el texto del aviso; el texto solo sale por la
// orden `missed` (permiso agent) y tampoco llega al registro.
// Aislado de esta máquina: TV_AUTOPAIR=0, gateway en un puerto propio (nunca 127.0.0.1:8004), su propio estado, y en el PATH
// un adb, pw-cat, pw-dump, wpctl y fogar-gw falsos delante de los de verdad (ni la tele real ni PipeWire).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { start } = require('./helpers/server');
const { startFakeGateway } = require('./helpers/fake-gateway');

const TEXT = 'Ha llegado el paquete de Correos';
let s, gw, bin;

before(async () => {
  gw = await startFakeGateway();
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'tvc-bin-'));
  for (const cmd of ['adb', 'pw-dump', 'wpctl', 'fogar-gw']) fs.writeFileSync(path.join(bin, cmd), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'pw-cat'), '#!/bin/sh\ncat >/dev/null\n', { mode: 0o755 });
  s = await start({ env: {
    PATH: `${bin}:${process.env.PATH}`, TV_AUTOPAIR: '0', TV_ADB: '127.0.0.1:9', TV_INPUT: 'hdmi-test',
    TV_GATEWAY_URL: gw.url, TV_GATEWAY_KEY: `${gw.key}-tele`,
  } });
});
after(async () => { await s.stop(); await gw.stop(); fs.rmSync(bin, { recursive: true, force: true }); });

/** Espera a que `pred()` (asíncrona) se cumpla, hasta `ms`. */
async function until(pred, what, ms = 8000) {
  const t0 = Date.now();
  for (;;) {
    if (await pred()) return;
    if (Date.now() - t0 > ms) throw new Error('timeout esperando ' + what);
    await new Promise(r => setTimeout(r, 50));
  }
}
const state = async () => (await s.api('/api/state')).json();

test('aviso con la tele sin lectura (TV_ADB): el estado público lleva unseen y nunca el texto', async () => {
  await until(() => gw.eventReqs.length > 0, 'que la tele abra /events');
  assert.equal(new URL(gw.eventReqs[0].url, 'http://x').searchParams.get('audio'), '1');
  assert.equal((await state()).unseen, false);
  const c = await s.ws(s.token);
  try {
    await c.wait(m => m.t === 'state');
    gw.pushEvent({ type: 'turn_start', turn_id: 'p1', conversation: 'conv-1', origin: 'push', by: null }, 1);
    gw.pushEvent({ type: 'token', turn_id: 'p1', conversation: 'conv-1', text: TEXT.slice(0, 12) }, 2);
    gw.pushEvent({ type: 'audio', turn_id: 'p1', conversation: 'conv-1', data: Buffer.alloc(480, 1).toString('base64') });
    gw.pushEvent({ type: 'token', turn_id: 'p1', conversation: 'conv-1', text: TEXT.slice(12) }, 3);
    gw.pushEvent({ type: 'turn_end', turn_id: 'p1', conversation: 'conv-1', reason: 'complete' }, 4);
    // la difusión a los mandos: unseen, sin el texto
    const st = await c.wait(m => m.t === 'state' && m.unseen === true, 8000);
    assert.ok(!JSON.stringify(st).includes('paquete'), 'el estado difundido no lleva el texto');
    const api = await state();
    assert.equal(api.unseen, true);
    assert.ok(!JSON.stringify(api).includes('paquete'), '/api/state tampoco');
    assert.ok(!c.seen.some(m => JSON.stringify(m).includes('paquete')), 'ningún mensaje al mando lleva el texto sin pedirlo');
    // el texto solo sale por la orden `missed` (agent), y entero
    const r = await c.rpc({ t: 'missed', op: 'list' });
    assert.equal(r.items.length, 1);
    assert.equal(r.items[0].text, TEXT);
    assert.equal(r.items[0].conversation, 'conv-1');
    // repetido tras una reanudación (mismo turn_id): no se guarda dos veces
    gw.pushEvent({ type: 'turn_start', turn_id: 'p1', conversation: 'conv-1', origin: 'push', by: null }, 5);
    gw.pushEvent({ type: 'token', turn_id: 'p1', conversation: 'conv-1', text: TEXT }, 6);
    gw.pushEvent({ type: 'turn_end', turn_id: 'p1', conversation: 'conv-1', reason: 'complete' }, 7);
    // un turno de este mismo aparato (by.self) tampoco entra
    gw.pushEvent({ type: 'turn_start', turn_id: 'own', conversation: 'conv-1', origin: 'user', by: { device_id: 'd', name: 'Salón', self: true } }, 8);
    gw.pushEvent({ type: 'token', turn_id: 'own', conversation: 'conv-1', text: 'propio' }, 9);
    gw.pushEvent({ type: 'turn_end', turn_id: 'own', conversation: 'conv-1', reason: 'complete' }, 10);
    // un aviso posterior sí: marca de que lo anterior ya se procesó
    gw.pushEvent({ type: 'turn_start', turn_id: 'p2', conversation: 'conv-1', origin: 'push', by: null }, 11);
    gw.pushEvent({ type: 'token', turn_id: 'p2', conversation: 'conv-1', text: 'Segundo' }, 12);
    gw.pushEvent({ type: 'turn_end', turn_id: 'p2', conversation: 'conv-1', reason: 'complete' }, 13);
    await until(async () => (await c.rpc({ t: 'missed', op: 'list' })).items.length === 2, 'el segundo aviso');
    const texts = (await c.rpc({ t: 'missed', op: 'list' })).items.map(x => x.text);
    assert.deepEqual(texts.sort(), ['Segundo', TEXT].sort());
    assert.ok(!s.logs().includes('paquete'), 'el registro no lleva el texto');
  } finally { c.close(); }
});

test('aviso guardado: sin ver, sin su texto en el estado ni en el registro, y «Hecho» llega al gateway', async () => {
  const c = await s.ws(s.token);
  try {
    await c.rpc({ t: 'missed', op: 'seen' });
    const n = { id: 'n1', automation_id: 'a1', kind: 'timer', text: 'lentejas', due_at: new Date().toISOString(), late: false, ring: true, ring_until: null, owner: 'home', conversation: null };
    gw.notices.push(n);
    gw.pushEvent({ type: 'notice', notice: n }, 20);
    await until(async () => (await state()).unseen === true, 'unseen');
    const r = await c.rpc({ t: 'missed', op: 'list' });
    assert.deepEqual(r.items.map(x => [x.id, x.text]), [['n1', 'Temporizador terminado: lentejas']]);
    assert.ok(!JSON.stringify(await state()).includes('lentejas'));
    assert.equal((await c.rpc({ t: 'missed', op: 'done', notice: 'n1' })).ok, 1);
    assert.deepEqual(gw.noticeCalls.map(x => [x.id, x.what]), [['n1', 'seen']], 'ni se pidió la voz ni se dio por visto antes');
    assert.equal((await state()).unseen, false);
    assert.ok(!s.logs().includes('lentejas'));
  } finally { c.close(); }
});

test('olvidar el gateway desde el mando quita sus avisos sin ver', async () => {
  const c = await s.ws(s.token);
  try {
    const n = { id: 'n9', automation_id: null, kind: 'reminder', text: 'x', due_at: new Date().toISOString(), late: false, ring: true, ring_until: null, owner: 'home', conversation: null };
    gw.pushEvent({ type: 'notice', notice: n }, 30);
    await until(async () => (await state()).unseen === true, 'unseen');
    await c.rpc({ t: 'gateway', op: 'forget' });
    await until(async () => (await state()).unseen === false, 'que se quite');
  } finally { c.close(); }
});

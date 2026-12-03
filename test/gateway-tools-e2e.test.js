'use strict';
// Herramientas del agente por el servidor de verdad (#480): Gateway falso que manda un `tool_call` por /events y recoge la
// respuesta. Lo que llega por el gateway se ejecuta como un miembro de la casa (decisión de Sito, opción A), no con el
// token maestro, y con TV_DEBUG la orden no va entera al registro (solo su tipo). Aislado como notices-e2e.test.js.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { start } = require('./helpers/server');
const { startFakeGateway } = require('./helpers/fake-gateway');

let s, gw;
before(async () => {
  gw = await startFakeGateway();
  s = await start({ env: { TV_AUTOPAIR: '0', TV_DEBUG: '1', TV_GATEWAY_URL: gw.url, TV_GATEWAY_KEY: `${gw.key}-tele` } });
});
after(async () => { await s.stop(); await gw.stop(); });

async function until(pred, what, ms = 8000) {
  const t0 = Date.now();
  for (;;) {
    if (await pred()) return;
    if (Date.now() - t0 > ms) throw new Error('timeout esperando ' + what);
    await new Promise(r => setTimeout(r, 50));
  }
}
let n = 0;
/** Manda un tool_call y espera su respuesta. */
async function call(tool, args) {
  const callId = 'call-' + (++n);
  gw.pushEvent({ type: 'tool_call', call_id: callId, tool, args, audience: { kind: 'household' }, deadline_ms: 20000 });
  await until(() => gw.toolResults.some(r => r.callId === callId), 'la respuesta de ' + tool);
  return gw.toolResults.find(r => r.callId === callId).body;
}

test('por el gateway, rol de miembro: lo que la tele no deja a un miembro (presentaciones, por defecto) tampoco al agente', async () => {
  await until(() => gw.catalogs.length > 0, 'el catálogo');
  // con permisos de admin (el token maestro) se intentaría poner la plantilla; un miembro, por defecto, no puede
  assert.deepEqual(await call('tv_present', { kind: 'reminder', data: { title: 'Hola' } }), { ok: true, result: { error: 'Las presentaciones no están permitidas' } });
  // la orden de un miembro igual que por la API con el token maestro sí sirve (abrir webs está permitido por defecto)
  const r = await call('tv_idle', { op: 'get' });
  assert.equal(r.ok, true);
  assert.equal((await call('tv_state', {})).ok, true);
});

test('con TV_DEBUG, una orden del agente va al registro solo con su tipo, nunca con sus argumentos', async () => {
  await call('tv_type', { text: 'texto-privado-del-agente' });
  await until(() => /cmd .*"t":"text"/.test(s.logs()), 'la línea de depuración');
  assert.ok(!s.logs().includes('texto-privado-del-agente'), 'los argumentos no van al registro');
});

'use strict';
// La conversación de la tele no se pinta en el mundo principal de una web ajena.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REMOTE = path.join(__dirname, '..', 'remote');
const { createTalkView } = require(path.join(REMOTE, 'src', 'tv', 'talk-view'));

const PUB = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-vista-'));
fs.mkdirSync(path.join(PUB, 'shared'));
fs.copyFileSync(path.join(REMOTE, 'public', 'shared', 'tokens-tv.css'), path.join(PUB, 'shared', 'tokens-tv.css'));
fs.writeFileSync(path.join(PUB, 'tv-agent.js'), '/*MIN*/window.TVAgent=window.TVAgent||{render(){return true},hide(){}};\n');
test.after(() => fs.rmSync(PUB, { recursive: true, force: true }));

function fakeCdp() {
  const c = { session: {}, calls: [], ids: 0 };
  c.call = async (method, p = {}) => {
    c.calls.push({ method, ...p });
    if (method === 'Runtime.evaluate') return { result: { value: true } };
    return method === 'Page.addScriptToEvaluateOnNewDocument' ? { identifier: String(++c.ids) } : {};
  };
  return c;
}
// una web ajena delante
const WEB = { ctx: 'web', night: false, calm: false, glass: 'auto', colors: null, page: { url: 'https://ajena.example/' } };
const tick = async (t, ms) => { t.mock.timers.tick(ms); for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); };
// lo que llega al mundo principal: Runtime.evaluate sin contextId y scripts de documento nuevo sin worldName
const mainWorld = calls => calls.filter(c => (c.method === 'Runtime.evaluate' && c.contextId === undefined)
  || (c.method === 'Page.addScriptToEvaluateOnNewDocument' && !c.worldName)).map(c => c.expression || c.source || '');

const SECRETO_P = 'cuando tengo la cita del especialista XYZZY?';
const SECRETO_R = 'Tienes cita el martes a las 10 PLUGH.';

test('control: la capa pinta el turno nuevo (el test no falla por otra cosa)', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cdp = fakeCdp();
  const v = createTalkView({ cdp, pub: PUB, context: () => WEB });
  v.turn('panel'); v.you('pon musica tranquila', true); await tick(t, 200);
  assert.ok(cdp.calls.some(c => c.method === 'Runtime.evaluate' && (c.expression || '').includes('pon musica tranquila')));
});

// un origen de terceros. Daño: la pregunta y respuesta de otra persona, de un turno ya cerrado, llegan a su mundo principal.
test('la conversación anterior, ya cerrada, no debe llegar al mundo principal de la web ajena en el turno siguiente', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cdp = fakeCdp();
  const v = createTalkView({ cdp, pub: PUB, context: () => WEB });
  v.turn('panel'); v.you(SECRETO_P, true); v.fogar(SECRETO_R); await tick(t, 200);
  v.done(); await tick(t, 60000);                       // la capa se cierra sola (4 s + 45 ms por letra)
  assert.equal(v.watching(), false, 'la capa ya está cerrada');
  const n = cdp.calls.length;
  v.turn('panel'); v.you('pon musica', true); await tick(t, 200);   // otra persona, otro turno, mucho después
  const fuga = mainWorld(cdp.calls.slice(n)).filter(e => e.includes('XYZZY') || e.includes('PLUGH'));
  assert.deepEqual(fuga.map(e => e.slice(0, 60) + '…' + e.slice(e.indexOf('XYZZY') - 20, e.indexOf('XYZZY') + 60)), [],
    'el turno anterior va al mundo principal de la web ajena');
});

// (window.__tvAgentRestore global, TVAgent que la web puede suplantar, shadow DOM abierto).

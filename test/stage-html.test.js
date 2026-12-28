'use strict';
// Escenario con «presentaciones» concedidas a quien no es admin: plantillas sí, HTML propio en el origen de la tele no.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { start } = require('./helpers/server');
const { startFakeCdp } = require('./helpers/fake-cdp');

const sha = x => crypto.createHash('sha256').update(x).digest('hex');
const GUEST = '5e'.repeat(16);
let s, cdp;

before(async () => {
  cdp = await startFakeCdp();
  const now = Date.now();
  s = await start({ cdpPort: cdp.port, files: {
    'devices.json': [{ id: 'aa000001', name: 'Invitado', role: 'guest', h: sha(GUEST), created: now, seen: now, expires: now + 3600e3 }],
    'access.json': { guestHours: 24, guest: { stage: true }, member: {} },
  } });
  await cdp.waitFor(m => m.method === 'Target.attachToTarget');
});
after(async () => { if (s) await s.stop(); if (cdp) await cdp.close(); });

test('control: con «presentaciones», un invitado pone una plantilla sin html', async () => {
  const g = await s.ws(GUEST);
  try {
    assert.equal((await g.wait(m => m.t === 'me')).perms.stage, true);
    const r = await g.rpc({ t: 'present', kind: 'slides', data: { slides: [{ title: 'Hola' }] } });
    assert.ok(!r.error, JSON.stringify(r));
  } finally { g.close(); }
});

test('con «presentaciones», un invitado no pone HTML propio (show ni diapositivas con html)', async () => {
  const g = await s.ws(GUEST);
  try {
    await g.wait(m => m.t === 'me');
    const n = cdp.calls.length;
    const show = await g.rpc({ t: 'show', html: '<p>hola</p><script>1</script>' });
    const slides = await g.rpc({ t: 'present', kind: 'slides', data: { slides: [{ html: '<b>x</b>' }] } });
    const navs = cdp.calls.slice(n).filter(m => m.method === 'Page.navigate').map(m => m.params.url);
    assert.ok(show.error && slides.error, JSON.stringify({ show, slides, navs }));
    assert.deepEqual(navs, []);
  } finally { g.close(); }
});

test('con «presentaciones», un invitado no pone diapositivas con imágenes de casa o de este equipo', async () => {
  const g = await s.ws(GUEST);
  try {
    await g.wait(m => m.t === 'me');
    const casa = [];
    for (const image of ['http://192.168.1.50/snapshot.jpg', 'http://127.0.0.1:9222/json', 'https://10.0.0.2/a.png', 'http://example.org/a.png']) {
      const r = await g.rpc({ t: 'present', kind: 'slides', data: { slides: [{ title: 'x', image }] } });
      if (!r.error) casa.push(image);
    }
    assert.deepEqual(casa, [], 'imágenes que no son de una web pública por https que se aceptaron');
    const ok = await g.rpc({ t: 'present', kind: 'slides', data: { slides: [{ title: 'x', image: 'https://example.org/a.png' }] } });
    assert.ok(!ok.error, 'control: una imagen pública por https sí: ' + JSON.stringify(ok));
  } finally { g.close(); }
});

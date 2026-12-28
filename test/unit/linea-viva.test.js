'use strict';
// La línea viva (remote/public/shared/linea-viva.js) calcula la palabra sin DOM: se evalúa en un vm sin document y la
// palabra quieta («rest») cae en la caja que daba getPointAtLength en Chromium (113,272–886,728 de ancho en el lienzo
// de 1000 × 420; el trazo sobresale media anchura), con un motor de dibujo falso que apunta las coordenadas.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'remote', 'public', 'shared', 'linea-viva.js'), 'utf8');

test('la palabra se calcula sin DOM y en la misma caja que con getPointAtLength', () => {
  const ctx = vm.createContext({});
  vm.runInContext(SRC, ctx);
  const eng = ctx.FogarLineaViva.make();
  eng.still('rest');
  const xs = [];
  const rec = (...a) => { for (let i = 0; i < a.length; i += 2) xs.push(a[i]); };
  const c = new Proxy({}, { get: (o, k) => (['moveTo', 'lineTo', 'quadraticCurveTo'].includes(k) ? rec : k === 'arc' ? x => xs.push(x) : typeof k === 'string' && /^[a-z]/.test(k) ? () => ({ addColorStop() {} }) : undefined), set: () => true });
  eng.draw(c, 4.4, [[0, '#fff'], [1, '#fff']]);
  assert.ok(xs.length > 100, 'dibuja la palabra');
  assert.ok(Math.abs(Math.min(...xs) - 113.272) < 2.5 && Math.abs(Math.max(...xs) - 886.728) < 2.5, `caja ${Math.min(...xs)}–${Math.max(...xs)}`);
});

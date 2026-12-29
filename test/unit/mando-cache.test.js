'use strict';
// El mando con huella (src/transport/static.js): el JS y el CSS del mando se guardan en el móvil con caché larga, y tras
// actualizar la tele el mando que se vuelve a abrir carga la versión nueva entera, nunca una mezcla con la vieja.
// Se recorre el grafo de verdad: index.html (src/href) y, desde cada módulo, sus import relativos, resueltos como el
// navegador (new URL(rel, url)).
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStatic, IMMUTABLE } = require(path.join(__dirname, '..', '..', 'remote', 'src', 'transport', 'static'));

const PUB = path.join(__dirname, '..', '..', 'remote', 'public');
const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
function copyPublic() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tvc-mando-cache-'));
  dirs.push(d);
  fs.cpSync(PUB, d, { recursive: true });
  return d;
}

/** Pide p al servidor estático como lo haría el navegador. @returns {{ code: number, h: any, body: string }} */
function get(st, p, headers = {}) {
  let code = 0, h = {}, body = '';
  st.serve({ method: 'GET', headers }, { writeHead(c, hh) { code = c; h = hh; }, end(b) { body = b ? String(b) : ''; } }, p);
  return { code, h, body };
}

// import estáticos (import … from '…', import '…', export … from '…'), import('…') y new URL('…', import.meta.url)
const IMPORTS = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"](\.{1,2}\/[^'"]+)['"]|new URL\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g;
/** Todo lo que carga el mando al abrirlo (y lo que puede cargar después), con lo que se recibe de cada cosa. */
function crawl(st) {
  const index = get(st, '/index.html');
  assert.equal(index.code, 200);
  assert.equal(index.h['Cache-Control'], 'no-store', 'el HTML nunca se guarda: es el que trae la huella nueva');
  const seen = new Map(), todo = [];
  for (const [, , u] of index.body.matchAll(/\b(src|href)="(\/(?:mando|shared)\/[^"]+|\/v\/[^"]+)"/g)) todo.push(u);
  while (todo.length) {
    const u = todo.pop();
    if (seen.has(u)) continue;
    const r = get(st, u);
    seen.set(u, r);
    if (!u.endsWith('.js')) continue;
    for (const m of r.body.matchAll(IMPORTS)) todo.push(new URL(m[1] || m[2], 'http://tele' + u).pathname);
  }
  return seen;
}

test('mando: todo su JS y su CSS se pide con la huella de ahora y se guarda un año; el HTML y sw.js, nunca', () => {
  const st = createStatic({ dir: copyPublic() });
  assert.match(st.version, /^[0-9a-f]{12}$/);
  const all = crawl(st);
  assert.ok(all.size >= 40, `el grafo entero (${all.size})`);
  for (const [u, r] of all) {
    assert.ok(u.startsWith(`/v/${st.version}/`), 'con huella: ' + u);
    assert.equal(r.code, 200, u);
    assert.equal(r.h['Cache-Control'], IMMUTABLE, u);
  }
  for (const p of ['/mando/app.js', '/mando/features/mic-worklet.js', '/shared/linea-viva.js', '/mando/styles/mando.css', '/mando/theme.js'])
    assert.ok(all.has(`/v/${st.version}${p}`), 'en el grafo: ' + p);
  assert.equal(get(st, '/sw.js').h['Cache-Control'], 'no-store');
  // sin huella, como antes (offline.html del service worker, el reposo, la tele)
  assert.equal(get(st, '/mando/app.js').h['Cache-Control'], 'no-store');
  // solo JS y CSS de /mando/ y /shared/: el HTML, el SW o lo que no existe no se sirven con huella
  for (const p of ['/index.html', '/sw.js', '/idle-app.js', '/mando/nada.js', '/manifest.webmanifest'])
    assert.equal(get(st, `/v/${st.version}${p}`).code, 404, p);
});

test('actualizar la tele y volver a abrir el mando carga lo nuevo entero, nunca una mezcla', () => {
  const dir = copyPublic();
  const v1 = createStatic({ dir });
  const before = crawl(v1);
  // la versión nueva cambia un solo módulo, hondo en el grafo (lo importa otro módulo, no index.html)
  const deep = path.join(dir, 'mando', 'ui', 'seg.js');
  fs.appendFileSync(deep, '\n// versión nueva\n');
  const v2 = createStatic({ dir });
  assert.notEqual(v2.version, v1.version);
  const now = crawl(v2);
  assert.equal(now.size, before.size, 'el mismo grafo');
  // ninguna URL del mando nuevo es una que el móvil ya tenga guardada: nada viejo puede salir de la caché
  for (const u of now.keys()) {
    assert.ok(u.startsWith(`/v/${v2.version}/`), u);
    assert.ok(!before.has(u), 'URL de la versión vieja: ' + u);
  }
  assert.match(now.get(`/v/${v2.version}/mando/ui/seg.js`).body, /versión nueva/);
  // y la versión vieja, desde una página abierta antes de actualizar: 404, nunca lo de ahora (sería una mezcla)
  const old = get(v2, `/v/${v1.version}/mando/ui/seg.js`);
  assert.equal(old.code, 404);
  assert.equal(old.h['Cache-Control'], 'no-store');
  assert.ok(!old.body.includes('versión nueva'));
  // lo único que el mando pide tarde (el worklet, al pulsar el micro) se precarga al abrirlo: ya lo tiene de su versión
  assert.ok(before.has(`/v/${v1.version}/mando/features/mic-worklet.js`));
  assert.match(get(v1, '/index.html').body, new RegExp(`<link rel="modulepreload" href="/v/${v1.version}/mando/features/mic-worklet\\.js">`));
  // sin cambios, la huella no cambia (un reinicio no obliga a bajarlo todo otra vez)
  assert.equal(createStatic({ dir }).version, v2.version);
});

test('la huella cambia con cualquier fichero de /mando/ o /shared/ que se pida con ella, y no con lo demás', () => {
  const dir = copyPublic();
  const v = () => createStatic({ dir }).version;
  const v0 = v();
  fs.appendFileSync(path.join(dir, 'idle-app.js'), '\n//x\n');
  assert.equal(v(), v0, 'el reposo no es del mando');
  fs.appendFileSync(path.join(dir, 'shared', 'tokens-mando.css'), '\n/*x*/\n');
  const v1 = v();
  assert.notEqual(v1, v0, 'CSS compartido');
  fs.appendFileSync(path.join(dir, 'mando', 'theme.js'), '\n//x\n');
  assert.notEqual(v(), v1, 'script clásico');
});

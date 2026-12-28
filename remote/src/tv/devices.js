'use strict';
// @ts-check
// Adaptadores pequeños de la tele: puntero X real (helper en Python), volumen (PipeWire con wpctl),
// sondeo de la página (vídeo y scroll) y el código de emparejar pintado encima de lo que se vea.
const path = require('node:path');
const { spawn: nodeSpawn, execFile } = require('node:child_process');

// ── puntero: líneas «m dx dy», «w dx dy», «c 1», «b 1 1» del mando al helper XTest
const RE_PTR = /^(?:[mw] -?\d{1,4}(?:\.\d{1,2})? -?\d{1,4}(?:\.\d{1,2})?|[bc] [1-3](?: [01])?)$/;
/**
 * @param {{ script: string, display: string, disabled?: boolean, log: { debug: Function }, spawn?: typeof nodeSpawn }} o
 */
function createPointer({ script, display, disabled = false, log, spawn = nodeSpawn }) {
  let ptr = null;
  function start() {
    if (disabled) return;
    ptr = spawn('python3', [script], { stdio: ['pipe', 'ignore', 'inherit'], env: { ...process.env, DISPLAY: display } });
    ptr.stdin.on('error', () => {});
    ptr.on('exit', () => { ptr = null; setTimeout(start, 1000); });
  }
  /** @param {string} s */
  function line(s) {
    if (!RE_PTR.test(s)) return false;
    log.debug('ptr', s);
    if (ptr && ptr.stdin.writable) ptr.stdin.write(s + '\n');
    return true;
  }
  return { start, line };
}

// ── volumen: el altavoz por defecto de PipeWire
const SINK = '@DEFAULT_AUDIO_SINK@';
/**
 * @param {{ runtimeDir: string, exec?: (args: string[]) => Promise<string> }} o
 */
function createAudio({ runtimeDir, exec }) {
  const env = { ...process.env, XDG_RUNTIME_DIR: runtimeDir };
  const wp = exec || (args => new Promise(r => execFile('wpctl', args, { env, timeout: 2000 }, (e, o) => r(e ? '' : o))));
  return {
    /** @returns {Promise<{ vol: number, muted: boolean } | null>} */
    async read() {
      const m = /Volume:\s*([\d.]+)(\s*\[MUTED\])?/.exec(await wp(['get-volume', SINK]));
      return m ? { vol: Math.round(parseFloat(m[1]) * 100), muted: !!m[2] } : null;
    },
    toggleMute: () => wp(['set-mute', SINK, 'toggle']),
    unmute: () => wp(['set-mute', SINK, '0']),
    /** @param {number} n pasos de 5 % (negativo = bajar) @param {number} [max] tope del dispositivo (volMax): al subir, nunca por encima */
    async step(n, max = 100) {
      if (n <= 0 || max >= 100) return wp(['set-volume', SINK, `${Math.abs(n) * 5}%${n > 0 ? '+' : '-'}`, ...(n > 0 ? ['-l', '1.0'] : [])]);
      const m = /Volume:\s*([\d.]+)/.exec(await wp(['get-volume', SINK]));
      if (!m) return '';
      return wp(['set-volume', SINK, (Math.min(max, Math.round(parseFloat(m[1]) * 100) + n * 5) / 100).toFixed(2)]);
    },
    /** @param {number} v de 0 a 100 */
    set: v => wp(['set-volume', SINK, (v / 100).toFixed(2)]),
  };
}

// ── sondeo de la página: [vídeo (-1 sin vídeo, 0 pausa, 1 suena), scrollY, alto total, alto visible, reproducción]
// `media` mira el primer <video> de cualquier tamaño (el mando y tv_state lo usan así). La reproducción «de verdad» va
// aparte (5.º valor): el <video> que suena con más área visible, como [área (0–1; 1 a pantalla completa), currentTime],
// o null si ninguno suena. Si es lo bastante grande y avanza, lo decide createPlaybackWatch (aquí no hay memoria).
const PLAYBACK_MIN_AREA = 0.6;        // parte del viewport que debe ocupar el vídeo (o estar a pantalla completa)
const PLAYBACK_MIN_READY = 3;         // readyState mínimo (HAVE_FUTURE_DATA): con menos aún no se ve imagen
const PLAYBACK_MIN_ADVANCE_S = 0.05;  // currentTime tiene que avanzar al menos esto entre dos lecturas
const PLAYBACK_DWELL_MS = 600;        // y seguir así este tiempo antes de dar `playback: true` (un tráiler que asoma, no)
const PLAYBACK_PROBE = '(()=>{let b=null;const f=document.fullscreenElement,W=innerWidth,H=innerHeight;' +
  'for(const v of document.querySelectorAll("video")){if(v.paused||v.ended||v.readyState<' + PLAYBACK_MIN_READY + ')continue;' +
  'const r=v.getBoundingClientRect(),w=Math.max(0,Math.min(r.right,W)-Math.max(r.left,0)),h=Math.max(0,Math.min(r.bottom,H)-Math.max(r.top,0));' +
  'const a=f&&(f===v||f.contains(v))?1:W&&H?w*h/(W*H):0;if(!b||a>b[0])b=[Math.round(a*1000)/1000,v.currentTime]}return b})()';
const PAGE_PROBE = '(()=>{const v=document.querySelector("video"),e=document.scrollingElement||document.documentElement;' +
  'return [v?(v.paused?0:1):-1,scrollY,e?e.scrollHeight:0,innerHeight,' + PLAYBACK_PROBE + ']})()';
const r3 = n => Math.round(n * 1000) / 1000;
/** Traduce lo que devuelve PAGE_PROBE: { media, scroll: {pos, size} de 0 a 1 y max (recorrido en px CSS), o null si no hay
 *  scroll }. Con max, el mando estima el pulgar mientras desplaza, sin esperar al sondeo */
function parseProbe(v) {
  if (!Array.isArray(v)) return null;
  const [m, y, h, ih] = v.slice(0, 4).map(Number);
  const max = h - ih;
  const scroll = Number.isFinite(max) && max > 4 && ih > 0 ? { pos: r3(Math.min(1, Math.max(0, y / max))), size: r3(Math.min(1, ih / h)), max: Math.round(max) } : null;
  return { media: Number.isFinite(m) ? m : null, scroll };
}
/**
 * El 5.º valor de PAGE_PROBE: el vídeo que suena con más área, o null.
 * @param {any} v lo que devolvió PAGE_PROBE @returns {{ area: number, t: number } | null}
 */
function parsePlayback(v) {
  const p = Array.isArray(v) ? v[4] : null;
  if (!Array.isArray(p)) return null;
  const area = Number(p[0]), t = Number(p[1]);
  return Number.isFinite(area) && Number.isFinite(t) ? { area, t } : null;
}
/**
 * Reproducción de verdad a partir de lecturas sucesivas: vídeo grande (o a pantalla completa) cuyo currentTime avanza
 * entre lecturas durante `dwellMs`. Cualquier lectura que no cumple lo pone a false al momento.
 * @param {{ dwellMs?: number, minArea?: number }} [o]
 */
function createPlaybackWatch({ dwellMs = PLAYBACK_DWELL_MS, minArea = PLAYBACK_MIN_AREA } = {}) {
  let prev = /** @type {{ t: number, at: number } | null} */ (null), since = /** @type {number | null} */ (null), on = false;
  return {
    /** @param {{ area: number, t: number } | null} pb @param {number} now ms @returns {boolean} */
    update(pb, now) {
      if (!pb || pb.area < minArea) { prev = null; since = null; return (on = false); }
      const moving = !!prev && pb.t - prev.t >= PLAYBACK_MIN_ADVANCE_S;
      if (!moving) since = null;
      else if (since === null) since = /** @type {{ at: number }} */ (prev).at; // cuenta desde la lectura en la que ya sonaba
      prev = { t: pb.t, at: now };
      return (on = moving && since !== null && now - since >= dwellMs);
    },
    get on() { return on; },
    reset() { prev = null; since = null; on = false; },
  };
}

// ── código de emparejar en la tele: se pinta encima de lo que haya (también a pantalla completa), en Fogar: `o.tok`
// son los tokens de la tele (shared/tokens-tv.css, como a la isla), puestos en el propio elemento porque la web de debajo
// no los tiene. Las medidas, en --u (1 px de la tele de 1920×1080)
function pairInPage(o) {
  const old = document.getElementById('__tvpair'); if (old) old.remove();
  if (!o) return;
  const host = document.fullscreenElement || document.documentElement;
  // sin tokens (no se pudieron leer), los valores de Fogar de reserva
  const u = n => `calc(${n} * var(--u, min(calc(100vw / 1920), calc(100vh / 1080))))`;
  // se pinta desde un mundo aislado y dentro de una sombra cerrada: la web que esté delante no puede leer el código. Todo
  // el estilo va dentro de la sombra y con !important (gana a la página también en el propio contenedor), con fuentes
  // genéricas y sin heredar nada de fuera: la página no puede cambiar la letra de las cifras ni esconderlas para medirlas
  const b = document.createElement('div'); b.id = '__tvpair';
  const root = b.attachShadow({ mode: 'closed' });
  b.style.cssText = o.tok || '';
  const st = document.createElement('style');
  st.textContent = `:host{all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;display:grid!important;
place-items:center!important;background:rgba(11,16,18,.78)!important;opacity:1!important;visibility:visible!important;overflow:hidden!important;
pointer-events:auto!important;transform:none!important;filter:none!important;contain:strict!important}
div{all:initial!important;display:block!important;font-family:system-ui,sans-serif!important;text-align:center!important;-webkit-font-smoothing:antialiased!important}
.c{background:var(--tv-surface, #1a2325)!important;border-radius:${u(32)}!important;padding:${u(44)} ${u(64)}!important;box-shadow:var(--tv-shadow-float, 0 24px 48px -24px rgba(0,0,0,.6))!important}
.k{font-size:${u(30)}!important;letter-spacing:.18em!important;text-transform:uppercase!important;color:var(--tv-accent, #d6cfc5)!important;font-weight:500!important}
.n{font-size:${u(30)}!important;margin-top:${u(10)}!important;color:var(--tv-text-soft, #a3acb3)!important}
.d{font-size:${u(120)}!important;font-weight:500!important;letter-spacing:.06em!important;margin:${u(22)} 0 ${u(6)}!important;font-variant-numeric:tabular-nums!important;color:var(--tv-text, #d6cfc5)!important}
.h{font-size:${u(30)}!important;color:var(--tv-text-soft, #a3acb3)!important}`;
  const el = (/** @type {string} */ cls, /** @type {string} */ text) => { const e = document.createElement('div'); e.className = cls; e.textContent = text; return e; };
  const c = document.createElement('div'); c.className = 'c';
  c.append(el('k', 'Nuevo mando'), el('n', o.name + ' quiere conectarse'), el('d', o.code.split('').join(' ')), el('h', 'Escribe este código en el mando'));
  root.append(st, c); host.appendChild(b);
  b.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220 });
}
/** @param {{ ready: boolean, session: string | null, targetId: string | null, worlds: Map<string, number>, call: Function }} cdp @param {() => string} [tok] los tokens de la tele */
function createPairScreen(cdp, tok = () => '') {
  /** En el mundo aislado de la tele de la pestaña de delante: false si no se pudo. @param {any} o */
  const paint = async o => {
    try {
      const contextId = await tvWorld(cdp);
      const r = await cdp.call('Runtime.evaluate', { expression: `(${pairInPage})(${JSON.stringify(o)})`, contextId });
      return !(r && r.exceptionDetails);
    } catch { return false; }
  };
  return {
    ready: () => !!(cdp.ready && cdp.session),
    showCode: (code, name) => paint({ code, name, tok: tok() }),
    hideCode: () => { paint(null); },
  };
}
/** El contexto del mundo aislado «tv» del marco principal (el mismo que el aviso de foco); lo crea si aún no está.
 *  @param {{ call: Function, worlds: Map<string, number>, targetId: string | null, session: string | null }} cdp */
async function tvWorld(cdp) {
  const known = cdp.worlds.get('tv');
  if (known) return known;
  const sid = cdp.session;
  const w = await cdp.call('Page.createIsolatedWorld', { frameId: cdp.targetId, worldName: 'tv' });
  if (cdp.session === sid) cdp.worlds.set('tv', w.executionContextId);
  return w.executionContextId;
}

module.exports = { createPointer, createAudio, createPairScreen, tvWorld, PAGE_PROBE, parseProbe, parsePlayback, createPlaybackWatch,
  PLAYBACK_MIN_AREA, PLAYBACK_MIN_READY, PLAYBACK_MIN_ADVANCE_S, PLAYBACK_DWELL_MS, RE_PTR, pairInPage, pointerScript: root => path.join(root, 'pointer.py') };

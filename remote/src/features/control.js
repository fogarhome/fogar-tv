'use strict';
// @ts-check
// Capacidad «control»: lo que hace un mando de toda la vida sobre la página de la tele. Navegar (con la dirección
// saneada), historial, reproducir/pausar y saltar en el vídeo, volumen de PipeWire, pulsar por texto o coordenadas,
// listar enlaces y capturar la pantalla. Cada orden lleva su permiso al lado.
const { publicUrlError, accountPage, safeUrl } = require('../auth/redact');
const { isGateway } = require('../auth/permissions');

const PERSONAL = 'Esta página es personal';

/** La capa del agente deja pasar el puntero (o deja de hacerlo). @param {boolean} on */
const AGENT_PASS = on => `window.TVAgent&&window.TVAgent.pass&&window.TVAgent.pass(${on})`;

/**
 * @param {{
 *   cdp: { call: Function }, state: any, broadcast: () => void, key: (k: string) => any,
 *   audio: { read: Function, toggleMute: Function, step: Function, set: Function },
 *   cfg: { HOME_URL: string, SELF: string, PUBLIC_URL?: string }, leaveStage: () => void,
 *   onLayout?: (url: string, layout: string) => void, onReload?: () => void, onNavigate?: () => void,
 *   netflix?: { isNetflix: (u: string) => boolean, open: (m: { url: string }) => Promise<any>, leave: () => Promise<void> },
 * }} deps   netflix: Netflix va en su propia pestaña (src/features/netflix.js); el resto de webs, en la de siempre
 *   onLayout: Fogar pidió un formato para la conversación en la página que abre (`layout` de tv_open / tv_open_app)
 *   onNavigate: se va a navegar (la conversación de la tele espera a que la página nueva se pinte antes de cerrarse)
 *   onReload: se volvió a cargar la página que ya se veía (abrir la misma URL o «recargar»): documento nuevo sin cambio de
 *   URL, que Chrome no avisa como cambio de página (tv_idle show en el reposo, tv_open_app en la portada de la app…)
 */
module.exports = function createControl({ cdp, state, broadcast, key, audio, cfg, leaveStage, onLayout = () => {}, onReload = () => {}, onNavigate = () => {}, netflix }) {
  const { HOME_URL, SELF } = cfg;
  // la dirección pública del mando (Tailscale Serve/Funnel) también es este equipo
  const selfHosts = new Set([SELF, cfg.PUBLIC_URL].filter(Boolean).map(u => { try { return new URL(String(u)).hostname.toLowerCase(); } catch { return ''; } }).filter(Boolean));
  function normUrl(s) {
    s = s.trim();
    if (!s || s.length > 2000) return null;
    if (s === HOME_URL) return s;
    if (/^https?:\/\//i.test(s)) return s;
    if (/^[a-z][a-z0-9+.-]*:(?!\d+(\/|$))/i.test(s)) return null; // otros esquemas (file:, javascript:, chrome:...) bloqueados
    const host = s.split(/[/?#]/)[0].replace(/:\d+$/, '');
    if (/^(localhost|\d{1,3}(\.\d{1,3}){3})$/i.test(host)) return 'http://' + s;
    if (/^[\w-]+(\.[\w-]+)+$/.test(host) && !/\s/.test(s)) return 'https://' + s;
    return 'https://www.google.com/search?q=' + encodeURIComponent(s);
  }
  /** @param {any} url @param {any} [layout] 'pill' | 'panel' (lo demás se ignora) */
  async function nav(url, layout) {
    const u = normUrl(String(url || ''));
    if (!u) return { error: 'dirección no permitida' };
    if (!u.startsWith(SELF + '/')) leaveStage(); // salimos del escenario
    if (typeof layout === 'string' && layout) onLayout(u, layout); // antes de navegar: vale en cuanto se llega
    onNavigate();
    if (netflix && netflix.isNetflix(u)) { const r = await netflix.open({ url: u }); return r.error ? r : { ok: 1, url: u }; }
    if (netflix) await netflix.leave();          // Netflix delante: se queda cargada detrás y se vuelve a la pestaña de siempre
    const same = u === state.url;               // tras volver de Netflix: la URL ya es la de la pestaña de siempre
    await cdp.call('Page.navigate', { url: u });
    if (same) onReload();
    return { ok: 1, url: u };
  }
  async function hist(delta) {
    const h = await cdp.call('Page.getNavigationHistory');
    const e = h.entries[h.currentIndex + delta];
    if (e) await cdp.call('Page.navigateToHistoryEntry', { entryId: e.id });
    return { ok: 1 };
  }
  /** Sin `want`, alterna; con 'play' o 'pause', deja el vídeo así («pausa» con la tele ya en pausa no la arranca).
   *  @param {'play' | 'pause'} [want] */
  async function playpause(want) {
    const r = await cdp.call('Runtime.evaluate', {
      expression: `(()=>{const w=${JSON.stringify(want || '')};const v=document.querySelector("video");if(!v)return -1;` +
        'if(w==="play"||(!w&&v.paused)){v.play();return 1}v.pause();return 0})()',
      returnByValue: true,
    });
    const v = r?.result?.value;
    if (v === -1) return want ? { error: 'no_video' } : key(' ');   // la barra espaciadora alterna: con `want` no sirve
    state.media = v; broadcast();
    return { playing: v === 1 };
  }

  // volumen (PipeWire o la tele por ADB). Las pulsaciones seguidas se agrupan en una sola llamada; `max` es el tope del
  // dispositivo (volMax), que PipeWire ignora y la tele respeta al fijar el número final
  async function volRead() {
    const v = await audio.read();
    if (v) { state.vol = v.vol; state.muted = v.muted; }
  }
  let volQ = 0, volRun = false, volMaxQ = 100;   // el lote de pulsaciones lleva el tope más bajo de quien ha pulsado
  /** @param {any} d @param {number} [max] */
  async function vol(d, max = 100) {
    if (d === 'mute') { await audio.toggleMute(); await volRead(); broadcast(); return { vol: state.vol, muted: state.muted }; }
    volQ += d === 'up' ? 1 : d === 'down' ? -1 : 0;
    volMaxQ = Math.min(volMaxQ, max);
    if (!volRun) {
      volRun = true;
      try {
        while (volQ) {
          const n = volQ, m = volMaxQ; volQ = 0; volMaxQ = 100;
          await audio.step(n, m);
        }
        await volRead();
      } finally { volRun = false; }
      broadcast();
    }
    return { vol: state.vol, muted: state.muted };
  }

  // interacción con la página actual: buscar y pulsar por texto, listar enlaces, clic por coordenadas, captura
  function clickable(pat, list) {
    const re = pat ? new RegExp(pat, 'i') : null;
    const out = [];
    for (const el of /** @type {NodeListOf<HTMLElement & { href?: string }>} */ (document.querySelectorAll('a,button,[role=button],[role=link],[role=menuitem],[role=tab],[tabindex],[aria-label]'))) {
      const t = (el.getAttribute('aria-label') || el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 120);
      if (!t || (re && !re.test(t))) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none') continue;
      const item = { text: t, href: el.href || undefined, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      if (!list) { el.click(); return { clicked: item }; }
      out.push(item); if (out.length >= 40) break;
    }
    return list ? out : null;
  }
  async function clickText(pat) {
    pat = String(pat || '').slice(0, 120);
    if (!pat) return { error: 'falta texto' };
    try { new RegExp(pat); } catch { return { error: 'expresión no válida' }; }
    const r = await cdp.call('Runtime.evaluate', { expression: `(${clickable})(${JSON.stringify(pat)}, false)`, returnByValue: true });
    return r?.result?.value || { error: 'no encontrado' };
  }
  async function links(pat) {
    pat = String(pat || '').slice(0, 120);
    try { if (pat) new RegExp(pat); } catch { return { error: 'expresión no válida' }; }
    const r = await cdp.call('Runtime.evaluate', { expression: `(${clickable})(${JSON.stringify(pat)}, true)`, returnByValue: true });
    return { items: r?.result?.value || [] };
  }
  async function clickAt(x, y) {
    x = Number(x); y = Number(y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return { error: 'coordenadas no válidas' };
    const base = { x, y, button: 'left', clickCount: 1 };
    // la membrana de la conversación (tv-agent.js) recibe el puntero para arrastrarla: el clic de Fogar pasa a través
    await cdp.call('Runtime.evaluate', { expression: AGENT_PASS(true) }).catch(() => {});
    try {
      await cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await cdp.call('Input.dispatchMouseEvent', { type: 'mousePressed', ...base });
      await cdp.call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base });
    } finally { await cdp.call('Runtime.evaluate', { expression: AGENT_PASS(false) }).catch(() => {}); }
    return { ok: 1 };
  }
  async function shot(m) {
    const lm = await cdp.call('Page.getLayoutMetrics');
    const v = lm.cssVisualViewport || lm.visualViewport;
    const w = Math.min(Math.max(Number(m.w) || 960, 320), 1920);
    const r = await cdp.call('Page.captureScreenshot', {
      format: 'jpeg', quality: 60, clip: { x: 0, y: 0, width: v.clientWidth, height: v.clientHeight, scale: Math.min(1, w / v.clientWidth) },
    });
    return { ok: 1, mime: 'image/jpeg', data: r.data };
  }
  async function seek(s) {
    s = Number(s);
    if (!Number.isFinite(s)) return { error: 'segundos no válidos' };
    // en Netflix, con su reproductor: si se toca currentTime del <video>, la web lo toma por manipulación y se cae (M7375)
    const r = await cdp.call('Runtime.evaluate', {
      expression: `(()=>{try{const vp=netflix.appContext.state.playerApp.getAPI().videoPlayer;const ids=vp.getAllPlayerSessionIds();const p=vp.getVideoPlayerBySessionId(ids.find(i=>i.startsWith("watch"))||ids[0]);const t=Math.max(0,p.getCurrentTime()+(${s})*1000);p.seek(t);return t/1000}catch{}const v=document.querySelector("video");if(!v)return -1;v.currentTime=Math.max(0,v.currentTime+(${s}));return v.currentTime})()`,
      returnByValue: true,
    });
    return r?.result?.value === -1 ? { error: 'no hay vídeo' } : { ok: 1, t: r?.result?.value };
  }
  async function volSet(v) {
    v = Math.min(100, Math.max(0, Number(v)));
    if (!Number.isFinite(v)) return { error: 'volumen no válido' };
    await audio.set(v);
    await volRead(); broadcast();
    return { vol: state.vol, muted: state.muted };
  }

  /** @type {import('../transport/commands').Command[]} */
  const commands = [
    // webs y navegación
    // quien no es admin, solo webs públicas (la misma regla que tv_open del agente, que ya la pasó en su herramienta)
    { t: 'nav', perm: 'web', run: async (m, ctx) => {
      const u = normUrl(String(m.url || ''));
      if (u && u !== HOME_URL && !ctx.P.admin && !isGateway(ctx.dev) && (await publicUrlError(u, { selfHosts }))) return { error: 'Esa dirección no se puede abrir desde aquí' };
      return nav(m.url, m.layout);
    } },
    // quien no es admin no lee una página de cuenta, y los enlaces le llegan sin query ni `#` (como tv_links del agente)
    { t: 'links', perm: 'web', run: async (m, ctx) => {
      if (ctx.P.admin) return links(m.text);
      if (accountPage(state.url)) return { error: PERSONAL };
      const r = await links(m.text);
      if (accountPage(state.url)) return { error: PERSONAL };
      if (!Array.isArray(r.items)) return r;
      return { ...r, items: r.items.map((/** @type {any} */ it) => ({ ...it, href: safeUrl(it.href) })) };
    } },
    { t: 'clicktext', perm: (m, P) => (!P.web ? 'Abrir webs no está permitido' : !P.admin && accountPage(state.url) ? PERSONAL : null), run: async (m, ctx) => {
      const r = await clickText(m.text);
      return ctx.P.admin || !r.clicked ? r : { clicked: { ...r.clicked, href: safeUrl(r.clicked.href) } };
    } },
    { t: 'click', perm: 'web', run: m => clickAt(m.x, m.y) },
    { t: 'home', run: () => nav(HOME_URL) },
    { t: 'back', perm: 'web', run: () => hist(-1) },
    { t: 'forward', perm: 'web', run: () => hist(1) },
    { t: 'reload', run: async () => { await cdp.call('Page.reload', {}); onReload(); return { ok: 1 }; } },
    { t: 'shot', perm: 'adminQuiet', run: m => shot(m) },
    // reproducción y volumen
    { t: 'pp', run: m => playpause(m.want === 'play' || m.want === 'pause' ? m.want : undefined) },
    { t: 'seek', run: m => seek(m.s) },
    { t: 'fs', run: () => key('f') },
    { t: 'vol', perm: (m, P) => (m.d === 'up' && state.vol !== null && state.vol >= P.volMax ? 'Volumen máximo: ' + P.volMax + ' %' : null), run: (m, ctx) => vol(m.d, ctx.P.volMax) },
    { t: 'volset', clamp: (m, P) => ({ ...m, v: Math.min(Number(m.v) || 0, P.volMax) }), run: m => volSet(m.v) },
  ];

  return { nav, normUrl, hist, playpause, vol, volSet, volRead, clickText, links, clickAt, shot, seek, commands };
};

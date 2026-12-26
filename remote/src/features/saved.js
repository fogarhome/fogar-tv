'use strict';
// @ts-check
// Temporizadores y avisos guardados del gateway (§21 de su protocolo): los temporizadores en marcha van a la isla y al reposo
// (idle.setTimers) y cada aviso, a la cola de los del agente (notices.say). El gateway manda: aquí no se guarda nada en disco.
// Se vuelve a leer todo (GET /automations y /notices) al conectar, tras un `resync` y con cada `automations_changed`; un evento
// que llega durante la lectura la repite, porque lo leído ya puede ser viejo. La cuenta atrás va con el reloj del gateway.
// Al llegar a cero el temporizador se queda en 0:00 hasta que llega su aviso (`automation_id`): solo el gateway sabe si acabó.
// Un aviso se dice una vez por arranque y sigue «sin ver» hasta que alguien lo atiende, aquí (mando) o en otro aparato.
// El texto es de la casa: nunca al registro.
const RETRY_MS = 30_000;
const GONE_MS = 15_000;                  // a cero y ya fuera de la lista: lo que se espera a su aviso antes de quitarlo
const DONE_MS = 90_000;                  // lo que queda a la vista un temporizador acabado
const SPEECH_MS = 60_000;
const FIRST_MS = 10_000;                 // sin empezar la voz en esto, los dos tonos: un temporizador no se queda mudo
const SNOOZE_S = 600;
const FRESH_MS = 10 * 60_000;            // leído de la lista (la tele arranca o vuelve): más viejo que esto ya no se dice

/** @typedef {{ id: string, automation_id?: string | null, kind: string, text: string | null, due_at: string, late: boolean, ring: boolean, conversation: string | null }} Notice */
/** @typedef {{ id: string, title: string, endsAt: number, duration: number, updated: number, done: boolean }} Timer */

/** Lo que sirve de una lista del gateway: con id y con fecha. @param {any} l @param {string} date @returns {any[]} */
const valid = (l, date) => (Array.isArray(l) ? l : []).filter(x => x && typeof x.id === 'string' && Date.parse(x[date]) > 0);
/** El cuerpo; el error de JSON.parse cita el texto, así que no se deja pasar. @param {Response} r */
const parse = r => r.json().catch(() => { throw new Error('respuesta no válida'); });

/** Dos tonos (PCM16, 24 kHz, mono) para cuando no hay voz. */
function chime() {
  const n = 7200, pcm = Buffer.alloc(n * 4);
  for (const [i, hz] of [660, 880].entries()) {
    for (let k = 0; k < n; k++) pcm.writeInt16LE(Math.round(9000 * Math.sin(2 * Math.PI * hz * k / 24000) * Math.min(1, k / 240, (n - k) / 2400)), (i * n + k) * 2);
  }
  return pcm;
}

/**
 * @param {{
 *   link: { onEvents: (fn: (ev: any) => void) => () => void, request: (path: string, o?: { method?: string, body?: any, timeoutMs?: number }) => Promise<Response>, key: () => string },
 *   idle: { setTimers: (l: Timer[]) => void },
 *   notices: { say: (n: { id: string, conversation: string, text: string, timer: boolean, silent: boolean, voice: () => AsyncIterable<Buffer> }) => void, close: (id: string) => void },
 *   onChange?: () => void, log?: { info: Function, warn: Function }, now?: () => number, retryMs?: number, goneMs?: number, doneMs?: number,
 * }} deps
 */
module.exports = function createSaved({ link, idle, notices, onChange = () => {}, log = { info() {}, warn() {} }, now = Date.now,
  retryMs = RETRY_MS, goneMs = GONE_MS, doneMs = DONE_MS }) {
  /** @type {Map<string, Timer>} */ let timers = new Map();
  /** @type {Map<string, any>} */ const leaving = new Map();   // temporizador → el reloj que lo quitará
  /** @type {Map<string, Notice>} */ let pending = new Map();  // sin ver
  /** @type {Set<string>} */ const told = new Set();           // de los pendientes, los que ya se dijeron o enseñaron
  /** @type {any} */ let retry = null;
  let reading = false, stale = false;
  let off = 0;                                                // reloj del gateway − reloj de la tele

  const paint = () => idle.setTimers([...timers.values()].sort((a, b) => a.endsAt - b.endsAt));
  const say = (/** @type {Notice} */ n) => (n.kind === 'timer' ? (n.text ? `Temporizador terminado: ${n.text}` : 'Ha terminado el temporizador')
    : (n.late ? 'Llega tarde: ' : '') + (n.text || 'Tienes un recordatorio'));

  /** @param {string} id @param {number} ms */
  function leave(id, ms) {
    if (leaving.has(id)) return;
    const t = setTimeout(() => { leaving.delete(id); if (timers.delete(id)) paint(); }, ms);
    if (t.unref) t.unref();
    leaving.set(id, t);
  }
  /** @param {string} id */
  function stay(id) { clearTimeout(leaving.get(id)); leaving.delete(id); }

  /** La voz del aviso; sin ella (503, red…), dos tonos. @param {string} id */
  async function* voice(id) {
    let any = false;
    try {
      const r = await Promise.race([link.request(`/notices/${encodeURIComponent(id)}/speech`, { method: 'POST', timeoutMs: SPEECH_MS }),
        new Promise((_, no) => { setTimeout(() => no(new Error('no empieza')), FIRST_MS); })]);
      if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
      for await (const c of /** @type {any} */ (r.body)) { any = true; yield Buffer.from(c); }
    } catch (e) { log.warn('avisos guardados: sin voz', e instanceof Error ? e.message : ''); }
    if (!any) yield chime();
  }

  /** @param {Notice} n @param {boolean} live acaba de saltar (si no, ya estaba en la lista) */
  function present(n, live) {
    pending.set(n.id, n);
    const t = n.automation_id ? timers.get(n.automation_id) : null;
    if (t && !t.done) {
      timers.set(t.id, { ...t, done: true, updated: now() });
      stay(t.id); leave(t.id, doneMs);
      paint();
    }
    if (told.has(n.id)) return;
    told.add(n.id);
    if (!live && !(n.ring && now() + off - Date.parse(n.due_at) < FRESH_MS)) return;   // solo en la lista: `ring` de un recordatorio no caduca
    notices.say({ id: n.id, conversation: n.conversation || '', text: say(n), timer: n.kind === 'timer', silent: !n.ring, voice: () => voice(n.id) });
  }

  /** @param {string} id */
  function closed(id) {
    const t = timers.get(pending.get(id)?.automation_id || '');
    if (t && t.done) { stay(t.id); timers.delete(t.id); paint(); }   // atendido: «¡Tiempo!» ya no pinta nada
    told.delete(id); notices.close(id);
    return pending.delete(id);
  }

  /** @param {any} list @param {any} unseen */
  function apply(list, unseen) {
    off = (Date.parse(list.now) || now()) - now();
    /** @type {Map<string, Timer>} */ const next = new Map();
    for (const a of valid(list.automations, 'next_at')) {
      if (a.kind !== 'timer') continue;
      const was = timers.get(a.id), end = Date.parse(a.next_at) - off;
      // `now` va en segundos enteros: sin esto cada lectura movería la cuenta hasta un segundo
      const endsAt = was && Math.abs(was.endsAt - end) < 1500 ? was.endsAt : end;
      next.set(a.id, { id: a.id, title: a.text || 'Temporizador', endsAt, duration: (a.duration_s || 0) * 1000, updated: was ? was.updated : now(), done: false });
      stay(a.id);
    }
    for (const t of timers.values()) {
      if (next.has(t.id)) continue;
      if (t.done) next.set(t.id, t);
      else if (t.endsAt <= now() + 1500) { next.set(t.id, t); leave(t.id, goneMs); }   // su aviso está al llegar
      else stay(t.id);                                                                  // cancelado
    }
    timers = next;
    paint();
    const seen = valid(unseen.notices, 'due_at');
    const ids = new Set(seen.map((/** @type {Notice} */ n) => n.id));
    for (const id of [...pending.keys()]) if (!ids.has(id)) closed(id);
    for (const n of seen) present(n, false);
    onChange();
  }

  /** @param {string} path */
  async function get(path) {
    const r = await link.request(path);
    if (r.status === 404 || (r.ok && !/json/.test(r.headers.get('content-type') || ''))) return null;   // gateway anterior: no los tiene
    if (r.status === 401 || r.status === 403) return null;    // la clave no vale o no tiene permiso: repetirlo no lo arregla
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return parse(r);
  }

  async function refresh() {
    if (reading) { stale = true; return; }
    reading = true;
    clearTimeout(retry);
    try {
      for (;;) {
        stale = false;
        const key = link.key();
        const [list, unseen] = await Promise.all([get('/automations'), get('/notices')]);
        if (!link.key()) break;
        if (stale || key !== link.key()) continue;
        if (list && unseen) apply(list, unseen); else clear();   // este gateway no los da: lo del anterior no vale
        break;
      }
    } catch (e) {
      if (!link.key()) return;                                  // olvidado mientras se leía
      log.warn('avisos guardados: no se pudieron leer', e instanceof Error ? e.message : '');
      retry = setTimeout(refresh, retryMs);
      if (retry.unref) retry.unref();
    } finally { reading = false; }
  }

  /** Sin gateway, o es otro: lo suyo deja de valer. */
  function clear() {
    clearTimeout(retry);
    stale = true;
    for (const id of [...leaving.keys()]) stay(id);
    for (const id of [...pending.keys()]) closed(id);
    timers = new Map();
    paint();
    onChange();
  }

  link.onEvents(ev => {
    if (reading && (ev.type === 'notice' || ev.type === 'notice_seen')) stale = true;
    if ((ev.type === 'ready' && ev.fresh) || ev.type === 'resync' || ev.type === 'automations_changed') refresh();
    else if (ev.type === 'refused') clear();
    else if (ev.type === 'notice') { for (const n of valid([ev.notice], 'due_at')) present(n, true); onChange(); }
    else if (ev.type === 'notice_seen') { if (closed(ev.id)) onChange(); }
  });

  /** Atender uno en el gateway; ya visto o borrado (404, 409) también vale: deja de estar pendiente. @param {string} id @param {string} what @param {any} [body] */
  async function attend(id, what, body) {
    try {
      const r = await link.request(`/notices/${encodeURIComponent(id)}/${what}`, { method: 'POST', body });
      if (!r.ok && r.status !== 404 && !(r.status === 409 && (await parse(r)).detail === 'notice_seen')) throw new Error(`HTTP ${r.status}`);
    } catch (e) {
      log.warn(`avisos guardados: ${what} falló`, e instanceof Error ? e.message : '');
      return false;
    }
    if (closed(id)) onChange();
    return true;
  }

  return {
    clear,
    count: () => pending.size,
    list: () => [...pending.values()].map(n => ({ id: n.id, text: n.kind === 'timer' ? say(n) : n.text || say(n), at: Date.parse(n.due_at) })),
    seen: (/** @type {string} */ id) => attend(id, 'seen'),
    // el mismo request_id para cada aviso: repetir la orden no crea dos
    snooze: (/** @type {string} */ id) => attend(id, 'snooze', { in_s: SNOOZE_S, request_id: `tele-${id}` }),
  };
};

'use strict';
// @ts-check
// Cliente de `GET /events?audio=1` del Fogar Gateway (Server-Sent Events, protocolo 5): avisos y turnos de otros aparatos.
// Se lee con `fetch` (EventSource no puede mandar `Authorization`) y el cuerpo se pasa al analizador SSE. Cada stream dura
// ~25 s y se cierra: se reabre con `Last-Event-ID` en el acto (o, si duró menos de LONG_STREAM_MS, tras `retryMs` o el
// `retry:` del gateway) sin cambiar el estado. Un error de red o un 5xx pasa a `reconnecting` con espera creciente (tope
// `maxBackoffMs`); el siguiente `ready` vuelve a `ok`.
// 401 (clave retirada o rotada) emite `rejected` y 403 (falta el permiso) emite `refused`: ambos paran sin reintentar.
// Siempre que se para solo (401, 403 o un fallo inesperado del bucle; no al llamar a stop()) queda en `off` y emite
// `stopped`, para que quien lo creó lo suelte y abra otro cuando haga falta.
// Los tipos de evento que no se conocen se ignoran. Los logs no llevan la clave ni texto, solo estados y códigos HTTP.
// Herramientas para el agente (#480), si se pasan `tools`: tras cada `ready` declara el catálogo (PUT /tools/catalog) si
// cambió o si el stream anterior se cerró hace más de `graceMs` (el gateway lo guarda 5 s tras cerrarse /events); un
// `tool_call` con `call_id` (no el de §5, que lleva `phase`) va a `tools.dispatch`, que contesta con POST /tools/calls/{id},
// y no se reenvía a los oyentes. El evento llega sin id: nunca se repite al reconectar.
const { createSseParser } = require('./sse');
const { putCatalog, postResult } = require('./client');

const MIN_RETRY_MS = 250;   // suelo del `retry:` que manda el gateway (un `retry: 0` no puede provocar un bucle caliente)
// un stream que acaba bien tras vivir al menos esto es el corte normal de ~25 s: se reabre en el acto, porque el audio de
// un aviso solo llega a quien escucha en ese momento (el gateway no lo repite) y la espera se comería ~1 s de voz.
// Uno que acaba antes espera el `retry:` (un gateway que cierra en seguida una y otra vez no provoca un bucle caliente)
const LONG_STREAM_MS = 5000;
// la gracia del gateway es 5 s: con este margen, un hueco más largo vuelve a declarar el catálogo
const CATALOG_GRACE_MS = 4000;

/**
 * @typedef {{type:'ready',conversation?:string} | {type:'resync',conversation?:string}
 *   | {type:'turn_start',turnId:string,conversation?:string,origin:string,by:{deviceId:string,name:string,self:boolean}|null}
 *   | {type:'token',turnId:string,conversation?:string,text:string}
 *   | {type:'audio',turnId:string,conversation?:string,pcm:Buffer}
 *   | {type:'turn_end',turnId:string,conversation?:string,reason:string}
 *   | {type:'turn_error',turnId:string,message:string,conversation?:string}
 *   | {type:'rejected'} | {type:'refused',reason:string} | {type:'stopped'} | ToolCall} EventsEvent
 * @typedef {{type:'tool_call',callId:string,tool:string,args:object,audience:object|null,conversation?:string,deadlineMs:number|null}} ToolCall
 * @typedef {{ buildCatalog: () => any, dispatch: (ev: ToolCall, post: (callId: string, result: any) => Promise<any>) => Promise<void> }} Tools
 */

/** @param {any} v */
const isPlain = v => !!v && typeof v === 'object' && !Array.isArray(v);

/** JSON del gateway → evento normalizado (null si el tipo no se conoce). @param {any} j @returns {EventsEvent | null} */
function normalize(j) {
  if (!isPlain(j)) return null;
  const turnId = String(j.turn_id ?? '');
  const conv = typeof j.conversation === 'string' ? { conversation: j.conversation } : {};
  switch (j.type) {
    case 'ready': return { type: 'ready', ...conv };
    case 'resync': return { type: 'resync', ...conv };
    case 'turn_start': {
      const b = j.by;
      const by = isPlain(b) ? { deviceId: String(b.device_id ?? ''), name: String(b.name ?? ''), self: b.self === true } : null;
      return { type: 'turn_start', turnId, ...conv, origin: String(j.origin ?? 'user'), by };
    }
    case 'token': return { type: 'token', turnId, ...conv, text: String(j.text ?? '') };
    case 'audio': return typeof j.data === 'string' ? { type: 'audio', turnId, ...conv, pcm: Buffer.from(j.data, 'base64') } : null;
    case 'turn_end': return { type: 'turn_end', turnId, ...conv, reason: String(j.reason ?? '') };
    case 'error': return { type: 'turn_error', turnId, ...conv, message: String(j.message ?? '') };
    case 'tool_call':   // el de las herramientas (#480); el de §5 (con `phase`, sin `call_id`) no se usa aquí
      if (typeof j.call_id !== 'string' || !j.call_id || typeof j.tool !== 'string') return null;
      return { type: 'tool_call', callId: j.call_id, tool: j.tool, args: isPlain(j.args) ? j.args : {}, audience: isPlain(j.audience) ? j.audience : null,
        ...conv, deadlineMs: typeof j.deadline_ms === 'number' ? j.deadline_ms : null };
    default: return null;
  }
}

/**
 * @param {{ base: string, key: string, log: { info: Function, warn: Function }, fetchImpl?: typeof fetch, retryMs?: number, maxBackoffMs?: number,
 *   longMs?: number, tools?: Tools | null, graceMs?: number }} o
 *   longMs: lo que debe durar un stream que acaba bien para reabrirlo sin esperar (LONG_STREAM_MS; las pruebas lo acortan)
 *   tools: las herramientas que la tele ofrece al agente (src/gateway/tools.js); graceMs: CATALOG_GRACE_MS
 */
function createEventsClient({ base, key, log, fetchImpl = fetch, retryMs = 1000, maxBackoffMs = 30_000, longMs = LONG_STREAM_MS, tools = null, graceMs = CATALOG_GRACE_MS }) {
  const subs = new Set();
  /** @type {'off' | 'ok' | 'reconnecting'} */ let state = 'off';
  /** @type {AbortController | null} */ let ctl = null;
  /** @type {NodeJS.Timeout | null} */ let timer = null;
  /** @type {string | null} */ let lastId = null;
  let baseMs = retryMs;     // el `retry:` del gateway, si lo manda
  let fails = 0;            // fallos seguidos desde el último `ready`
  let closedAt = 0;         // cuándo acabó el último stream
  /** @type {string | null} */ let sent = null;     // el catálogo que el gateway aceptó (JSON)
  let declaring = false, again = false, lastPut = '';

  /** PUT del catálogo si hace falta (ver arriba); uno a la vez, y si llega otro `ready` mientras, se mira otra vez al acabar. */
  function declare() {
    if (!tools) return;
    if (declaring) { again = true; return; }
    let catalog, json;
    try { catalog = tools.buildCatalog(); json = JSON.stringify(catalog); }
    catch (e) { log.warn('events: no se pudo armar el catálogo', e instanceof Error ? e.name : ''); return; }
    if (json === sent && Date.now() - closedAt < graceMs) return;
    declaring = true;
    putCatalog({ base, key, catalog, fetchImpl }).then(({ status, detail }) => {
      const ok = status >= 200 && status < 300;
      sent = ok ? json : null;
      // solo códigos y rutas de campo del gateway (nunca valores); una vez por cambio, no en cada reintento
      const d = typeof detail === 'string' ? detail : detail && typeof detail === 'object' ? [detail.code, detail.field, detail.error].filter(x => typeof x === 'string').join(' ') : '';
      const what = ok ? 'ok' : `HTTP ${status}${d ? ' ' + d.slice(0, 120) : ''}`;
      if (what === lastPut) return;
      lastPut = what;
      if (ok) log.info(`events: catálogo de herramientas declarado (${catalog.tools.length})`);
      else log.warn(`events: catálogo de herramientas rechazado (${what})`);
    }).finally(() => { declaring = false; if (again) { again = false; declare(); } });
  }

  /** Una llamada del agente: la atiende `tools.dispatch` y contesta por POST. @param {ToolCall} ev */
  function call(ev) {
    const post = (/** @type {string} */ callId, /** @type {any} */ result) => postResult({ base, key, callId, result, fetchImpl });
    Promise.resolve().then(() => /** @type {Tools} */ (tools).dispatch(ev, post))
      .catch(e => log.warn('events: tool_call con error', e instanceof Error ? e.name : ''));
  }

  /** @param {EventsEvent} ev */
  const emit = ev => { for (const fn of [...subs]) { try { fn(ev); } catch (e) { log.warn('events: oyente con error', e); } } };

  /** @param {number} ms @param {AbortSignal} signal */
  const sleep = (ms, signal) => new Promise(resolve => {
    const t = setTimeout(done, ms);
    t.unref();
    timer = t;
    signal.addEventListener('abort', done, { once: true });
    function done() { clearTimeout(t); signal.removeEventListener('abort', done); resolve(undefined); }
  });

  /** Una conexión: devuelve 'end' (fin normal), 'error' (red o 5xx) o 'stop' (401, 403 o stop()). @param {AbortSignal} signal */
  async function once(signal) {
    /** @type {Record<string, string>} */
    const headers = { Authorization: `Bearer ${key}`, Accept: 'text/event-stream' };
    if (lastId != null) headers['Last-Event-ID'] = lastId;
    let res;
    try { res = await fetchImpl(`${base}/events?audio=1`, { headers, signal }); }
    catch { return signal.aborted ? 'stop' : 'error'; }
    if (res.status === 401) { log.warn('events: 401, la clave ya no vale'); state = 'off'; emit({ type: 'rejected' }); return 'stop'; }
    if (res.status === 403) { log.warn('events: 403, falta el permiso'); state = 'off'; emit({ type: 'refused', reason: 'missing_scope' }); return 'stop'; }
    if (!res.ok || !res.body) { log.warn(`events: HTTP ${res.status}`); try { await res.body?.cancel(); } catch {} return 'error'; }
    const parser = createSseParser({
      onRetry: ms => { baseMs = Math.min(maxBackoffMs, Math.max(MIN_RETRY_MS, ms)); },
      onEvent: e => {
        if (signal.aborted) return;
        if (e.id != null) lastId = parser.lastId();
        let j; try { j = JSON.parse(e.data); } catch { return; }
        const ev = normalize(j);
        if (!ev) return;
        if (ev.type === 'tool_call') { if (tools) call(ev); return; }
        if (ev.type === 'ready') { fails = 0; if (state !== 'ok') { state = 'ok'; log.info('events: conectado'); } }
        emit(ev);
        if (ev.type === 'ready') declare();
      },
    });
    try { for await (const chunk of /** @type {any} */ (res.body)) parser.push(chunk); }
    catch { return signal.aborted ? 'stop' : 'error'; }
    return signal.aborted ? 'stop' : 'end';
  }

  /** @param {AbortController} mine */
  async function loop(mine) {
    while (!mine.signal.aborted) {
      const t0 = Date.now();
      const r = await once(mine.signal);
      closedAt = Date.now();
      if (r === 'stop' || mine.signal.aborted) return;
      if (r === 'end' && Date.now() - t0 >= longMs) continue;   // el corte normal: se reabre ya
      let wait = baseMs;
      if (r === 'error') {
        fails++;
        if (state !== 'reconnecting') log.warn('events: reconectando');
        state = 'reconnecting';
        wait = Math.min(maxBackoffMs, baseMs * 2 ** (fails - 1));
      }
      await sleep(wait, mine.signal);
    }
  }

  return {
    start() {
      if (ctl) return;
      const mine = ctl = new AbortController();
      state = 'reconnecting';
      fails = 0; baseMs = retryMs; sent = null;
      loop(mine).catch(e => log.warn('events: error inesperado', e instanceof Error ? e.message : String(e)))
        .finally(() => { if (ctl === mine) { ctl = null; state = 'off'; emit({ type: 'stopped' }); } });   // se paró solo
    },
    stop() {
      if (ctl) ctl.abort();
      ctl = null;
      if (timer) clearTimeout(timer);
      state = 'off';
    },
    /** @param {(ev: EventsEvent) => void} fn */
    on(fn) { subs.add(fn); return () => { subs.delete(fn); }; },
    state: () => state,
    lastId: () => lastId,
  };
}

module.exports = { createEventsClient };

'use strict';
// @ts-check
// Cliente del Fogar Gateway (STT local + agente + TTS) por WebSocket: ws://<host>:8004/ws/stream.
// Una sola sesión, perezosa: solo `ensure()` conecta (handshake → `ready`); no reconecta por su cuenta, quien la necesite
// vuelve a llamar a `ensure()`. Traduce los mensajes del Gateway a eventos simples (`GwEvent`) y deja el resto a quien escucha.
// Habla el protocolo 5 (el handshake lleva `token` y `protocol: 5`). Los cierres se leen por código (el `reason` no se
// compara): 4003 en el handshake emite `incompatible` (el gateway no entiende este protocolo: hay que actualizar la tele);
// 4010 en el handshake o 4200 con la sesión abierta emiten `rejected` (la clave ya no vale); cualquier otro 4000–4899 en
// el handshake, o 4020 y 4011 con la sesión abierta, `refused` (el agente no está permitido o no existe, o a la clave le
// falta el permiso `conversations:write`; la clave sigue valiendo). Los del handshake, antes de que ensure() resuelva false.
// 1000 (inactividad) y 1012 (el gateway se reinicia) son cierres normales: solo `down`.
// El audio que sale antes de `ready` se guarda (con tope) y sale en orden después. Los logs no llevan la clave ni texto,
// solo códigos de cierre y tamaños.
const { WebSocket } = require('ws');

const AUDIO_MAGIC = 0xA1;
// lo que es la tele (4.0); el micrófono es el del mando. `notices`: los avisos guardados los dice ella (features/saved.js), no el
// gateway por este WebSocket, que los daría por vistos sin que nadie los viera
const CAPABILITIES = ['screen', 'speaker', 'notices'];
const PROTOCOL = 5;
const PROTOCOL_UNSUPPORTED = 4003, BAD_KEY = 4010, KEY_REVOKED = 4200, AGENT_NOT_PERMITTED = 4020, PERMISSION_LOST = 4011;
/** 4000–4899: el gateway no deja y reintentar igual daría lo mismo (4900–4999 son pasajeros). @param {number} c */
const isFix = c => c >= 4000 && c < 4900;                    // frame de audio del Gateway: 0xA1 + turn_seq (uint16 BE) + PCM16 LE 24 kHz mono

/**
 * @typedef {{type:'partial',text:string} | {type:'final',text:string} | {type:'turn_start',turnId:string,seq:number,origin?:string,self?:boolean}
 *   | {type:'token',turnId:string,text:string} | {type:'turn_end',turnId:string} | {type:'audio',seq:number,pcm:Buffer,frame:Buffer}
 *   | {type:'turn_error',turnId:string,message:string} | {type:'down'} | {type:'rejected'} | {type:'incompatible'} | {type:'refused',reason:string} | ToolEvent} GwEvent
 */
/**
 * Llamada a herramienta del agente (solo llega si el Gateway tiene `tool_calls_enabled=true` para este cliente; no va en el handshake).
 * `args` solo en start (objeto o null); `ok` solo en end. El resultado no se propaga: nunca se pinta en crudo.
 * @typedef {{type:'tool',turnId:string,phase:'start',id:string,name:string,args:object|null}
 *   | {type:'tool',turnId:string,phase:'end',id:string,name:string,ok:boolean}} ToolEvent
 */

/** @param {any} v */
const isPlain = v => !!v && typeof v === 'object' && !Array.isArray(v);

/** tool_call del Gateway → ToolEvent (null si la fase no es start ni result). @param {any} m @returns {ToolEvent | null} */
function toolEvent(m) {
  const base = { type: /** @type {'tool'} */ ('tool'), turnId: m.turn_id, id: String(m.tool_call_id ?? ''), name: String(m.name ?? '') };
  if (m.phase === 'start') return { ...base, phase: 'start', args: isPlain(m.args) ? m.args : null };
  if (m.phase === 'result') return { ...base, phase: 'end', ok: m.is_error !== true };
  return null;
}

/**
 * @param {{ url: string, key: string, agent: string, log: { info: Function, warn: Function }, WebSocketImpl?: any, readyMs?: number, bufferMax?: number }} o
 */
function createGatewayClient({ url, key, agent, log, WebSocketImpl = WebSocket, readyMs = 5000, bufferMax = 131072 }) {
  /** @type {any} */ let ws = null;
  let ready = false;
  /** @type {string | null} */ let conversationId = null;   // ready.conversation.id de la sesión abierta
  /** @type {Promise<boolean> | null} */ let pending = null;
  /** @type {{ data: string | Buffer, audio: boolean }[]} */ let queue = [];
  let queued = 0;                                    // bytes de audio en `queue`
  const subs = new Set();

  /** @param {GwEvent} ev */
  const emit = ev => { for (const fn of [...subs]) { try { fn(ev); } catch (e) { log.warn('gateway: oyente con error', e); } } };

  const clearQueue = () => { queue = []; queued = 0; };

  /** Escribe ya si la sesión está lista; si solo está conectando, lo guarda; si no hay conexión, lo descarta. @param {string | Buffer} data @param {boolean} audio */
  function out(data, audio) {
    if (ready && ws) { try { ws.send(data); } catch {} return; }
    if (!ws) return;
    queue.push({ data, audio });
    if (audio) {
      queued += /** @type {Buffer} */ (data).length;
      while (queued > bufferMax) {                   // se descarta lo más antiguo
        const i = queue.findIndex(q => q.audio);
        if (i < 0) break;
        queued -= /** @type {Buffer} */ (queue[i].data).length;
        queue.splice(i, 1);
      }
    }
  }

  /** @param {Buffer} buf */
  function onBinary(buf) {
    if (buf.length < 3 || buf[0] !== AUDIO_MAGIC) return;
    emit({ type: 'audio', seq: buf.readUInt16BE(1), pcm: buf.subarray(3), frame: buf });
  }

  /** @param {any} m */
  function onJson(m) {
    switch (m && m.type) {
      case 'transcription_partial': return emit({ type: 'partial', text: String(m.text ?? '') });
      case 'transcription': return emit({ type: 'final', text: String(m.text ?? '') });
      case 'turn_start': return emit({ type: 'turn_start', turnId: m.turn_id, seq: m.turn_seq, origin: String(m.origin ?? 'user'), self: !m.by || m.by.self !== false });
      case 'token': return emit({ type: 'token', turnId: m.turn_id, text: String(m.text ?? '') });
      case 'turn_end': return emit({ type: 'turn_end', turnId: m.turn_id });
      case 'error': if (m.code === 'TURN_ERROR') emit({ type: 'turn_error', turnId: m.turn_id, message: String(m.message ?? '') }); return;
      case 'tool_call': { const ev = toolEvent(m); if (ev) emit(ev); return; }
      default: return;                               // status, interrupted…: no hacen falta
    }
  }

  function connect() {
    return new Promise(resolve => {
      const sock = new WebSocketImpl(url);
      ws = sock;
      let settled = false;
      const done = (/** @type {boolean} */ ok) => { if (settled) return; settled = true; clearTimeout(timer); resolve(ok); };
      const timer = setTimeout(() => {
        log.warn(`gateway: sin ready en ${readyMs} ms`);
        done(false);
        try { sock.terminate(); } catch {}
      }, readyMs);

      sock.on('open', () => {
        sock.send(JSON.stringify({ token: key, protocol: PROTOCOL, input_mode: 'audio', output_mode: ['audio', 'text', 'status'], capabilities: CAPABILITIES, ...(agent ? { agent } : {}) }));
      });
      sock.on('message', (/** @type {Buffer} */ data, /** @type {boolean} */ isBinary) => {
        if (sock !== ws) return;
        if (isBinary) return onBinary(Buffer.isBuffer(data) ? data : Buffer.from(data));
        let m; try { m = JSON.parse(data.toString()); } catch { return; }
        if (!ready && m && m.type === 'ready') {
          ready = true;
          conversationId = isPlain(m.conversation) && typeof m.conversation.id === 'string' && m.conversation.id ? m.conversation.id : null;
          const q = queue; clearQueue();
          for (const it of q) { try { sock.send(it.data); } catch {} }
          log.info('gateway: listo');
          return done(true);
        }
        if (ready) onJson(m);                        // antes de ready solo puede haber status
      });
      sock.on('error', (/** @type {NodeJS.ErrnoException} */ e) => { log.warn('gateway: error de conexión', e.code || e.name); });
      sock.on('close', (/** @type {number} */ code, /** @type {Buffer} */ reason) => {
        const was = ready;
        if (sock === ws) { ws = null; ready = false; conversationId = null; clearQueue(); }
        log.info(`gateway: cierre ${code}`);
        const why = String(reason || '').slice(0, 200);
        if (!was && code === PROTOCOL_UNSUPPORTED) emit({ type: 'incompatible' });
        else if (!was && code === BAD_KEY) emit({ type: 'rejected' });
        else if (!was && isFix(code)) emit({ type: 'refused', reason: why });
        done(false);
        if (!was || closing.has(sock)) return;
        if (code === KEY_REVOKED) emit({ type: 'rejected' });
        else if (code === AGENT_NOT_PERMITTED || code === PERMISSION_LOST) emit({ type: 'refused', reason: why });
        emit({ type: 'down' });
      });
    });
  }

  /** @type {Set<any>} */ const closing = new Set();  // sockets cerrados a propósito: no son un `down`

  return {
    /** Abre la sesión si hace falta; true cuando el Gateway la da por lista. Un ensure en curso se comparte. */
    ensure() {
      if (ready) return Promise.resolve(true);
      if (!pending) pending = connect().finally(() => { pending = null; });
      return pending;
    },
    /** @param {Buffer} buf PCM Float32 16 kHz mono */
    audio(buf) { out(buf, true); },
    end() { out(JSON.stringify({ type: 'end' }), false); },
    /** Corta el turno en curso; el Gateway lo cierra con su propio turn_end. */
    cancel() { out(JSON.stringify({ type: 'cancel' }), false); },
    /** `role`: quién habla en ESTE mensaje (`speaker_role`); un gateway que no lo conoce lo ignora.
     *  @param {string} text @param {'guest' | 'member' | 'admin'} [role] */
    send(text, role) { out(JSON.stringify({ type: 'send', text, ...(role ? { speaker_role: role } : {}) }), false); },
    /** @param {(ev: GwEvent) => void} fn */
    on(fn) { subs.add(fn); return () => { subs.delete(fn); }; },
    isReady: () => ready,
    /** El id de la conversación de la sesión abierta (`ready.conversation.id`), o null sin sesión. */
    conversation: () => (ready ? conversationId : null),
    close() {
      const sock = ws;
      ws = null; ready = false; conversationId = null; clearQueue();
      if (sock) { closing.add(sock); try { sock.close(); } catch {} }
    },
  };
}

/**
 * Las dos peticiones HTTP de las herramientas para el agente (#480): devuelven el código HTTP (0 si no hubo respuesta) y, si
 * es JSON, su `detail` (códigos estables, nunca valores). El cuerpo (argumentos, resultados) no va nunca al log.
 * @param {{ base: string, key: string, method: string, path: string, body: any, fetchImpl?: typeof fetch, timeoutMs?: number }} o
 * @returns {Promise<{ status: number, detail?: any }>}
 */
async function request({ base, key, method, path, body, fetchImpl = fetch, timeoutMs = 10_000 }) {
  try {
    const r = await fetchImpl(base + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    let detail; try { detail = /** @type {any} */ (await r.json())?.detail; } catch {}
    return { status: r.status, detail };
  } catch { return { status: 0 }; }
}
/** PUT /tools/catalog: el catálogo entero de la tele. @param {{ base: string, key: string, catalog: any, fetchImpl?: typeof fetch }} o */
const putCatalog = ({ catalog, ...o }) => request({ ...o, method: 'PUT', path: '/tools/catalog', body: catalog });
/** POST /tools/calls/{call_id}: la respuesta a una llamada. @param {{ base: string, key: string, callId: string, result: any, fetchImpl?: typeof fetch }} o */
const postResult = ({ callId, result, ...o }) => request({ ...o, method: 'POST', path: '/tools/calls/' + encodeURIComponent(callId), body: result });

module.exports = { createGatewayClient, putCatalog, postResult };

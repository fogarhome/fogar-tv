'use strict';
// @ts-check
// Avisos del agente en la tele: convierte los eventos de `/events` (link.onEvents) en tarjeta, voz o «sin ver».
// Solo atiende los turnos con `origin: 'push'` (avisos) y los de otros aparatos (`by.self === false`) en la conversación de
// la sesión de voz de la tele; estos últimos solo como texto, sin voz, y nunca van a «sin ver». Los turnos de este mismo
// aparato (`by.self === true`) ya llegan por el WebSocket (talk.js) y se descartan; un `turnId` ya tratado (se recuerdan los
// últimos 2000, lo que guarda el búfer del gateway) también, para que un `resync` o una reanudación no lo repitan.
// Qué hacer se decide AL `turn_start` con noticePolicy y una foto de la tele en ese momento (policyCtx), tomada después de
// mirar la tele de verdad (refresh: el vídeo de la página, Spotify, la entrada por ADB), también sin mandos conectados;
// esa lectura tiene un tope corto (freshMs) y, si tarda o falla, se decide con lo último que se sabe. Lo que llegue del
// aviso mientras tanto (texto, audio, su fin) se guarda como si esperara en la cola. Si el aviso tuvo
// que esperar en la cola, se vuelve a decidir con otra foto justo antes de salir (la tele pudo cambiar mientras: un «pon
// Netflix» → solo tarjeta; TDT o apagada → «sin ver»). Una tarjeta no pasa a hablar al salir: su audio no se guardó.
//   miss       → el texto se acumula y, en el turn_end, va a missed.add (si no está vacío); nada en la tele;
//   card       → tarjeta del agente (la misma vista que un turno propio), sin voz;
//   speak      → tarjeta y voz por el altavoz de la tele; la tarjeta se da por terminada cuando acaba de sonar;
//   speak-duck → igual, bajando la música (duck) antes del primer frame (con tope de espera) y subiéndola al acabar o al cortarse.
// Un aviso a la vez y en orden de llegada. Con la tele ocupada (busy: turno propio abierto o voz sonando) espera en la cola,
// mirando cada pollMs, y nunca habla encima; si espera más de maxWaitMs sale como tarjeta sin voz (cuando quede libre).
// Si un turno propio llega con un aviso ya en marcha (el usuario pulsa el micro, o su voz corta la del aviso), el aviso
// cede: la vista es del turno propio y el aviso ya no la toca (ni texto ni done), la música vuelve, el resto de su turno se
// ignora y deja el hueco al siguiente. No va a «sin ver»: se enseñó (o sonó) al menos en parte.
// Un turn_error o stop() dejan altavoz y música como estaban. El registro solo lleva ids, tipos y cuentas: nunca el texto.
const { noticePolicy } = require('./notice-policy');

const SEEN_MAX = 2000;                  // turnIds ya tratados que se recuerdan (los que puede repetir el búfer del gateway)
const DUCK_WAIT_MS = 1000;              // lo más que la voz espera a que baje la música (down puede tardar ~9 s)
const FRESH_MS = 500;                   // lo más que un aviso espera a la lectura de la tele antes de decidir
const RATE_MS = 24;                     // muestras por ms del PCM de los avisos (24 kHz)
const IDLE_GRACE_MS = 5000;             // tras end, si el altavoz no avisa, se da por acabado lo estimado más esto
const TURN_IDLE_MS = 60_000;            // un turno sin eventos en esto se da por acabado (un turn_end perdido no atasca la cola)
const MAX_BUFFER = 24_000 * 2 * 120;    // bytes de audio guardados como mucho mientras el aviso espera (~2 min)

/** @typedef {'miss' | 'card' | 'speak' | 'speak-duck'} Action */
/** Un aviso abierto. `voice`: null (aún no suena o ya no), 'opening' (bajando la música), 'on', 'ending' (tras end).
 * @typedef {{ id: string, conversation: string, action: Action, media: number, text: string, pcm: Buffer[], bytes: number,
 *   at: number, ended: boolean, painted: boolean, voice: null | 'opening' | 'on' | 'ending', ducked: boolean,
 *   samples: number, first: number, idleT: any, endT: any, yielded: boolean, peer: boolean, queued: boolean, saved: boolean, timer: boolean,
 *   deciding: boolean, ready: Promise<void> }} Item
 * `peer`: solo tarjeta y nunca a «sin ver»; `saved`: aviso guardado del gateway (say), que ya lleva su propia lista; `timer`: habla siempre;
 * `deciding`: aún se lee la tele (todo lo que llega se guarda); `ready`: se resuelve al decidir */

/**
 * @param {{
 *   link: { onEvents: (fn: (ev: any) => void) => () => void, conversation: () => string | null },
 *   policyCtx: () => { known: boolean, power: 'on'|'off'|null, src: 'fogar'|'tv'|null, media: number, music: boolean, hour: number, screen?: boolean },
 *   night: { from: number, to: number } | null,
 *   view: { turn: (mode: 'island' | 'panel', o?: { voice: boolean }) => void, fogar: (t: string) => void, done: () => void },
 *   speaker: { start: () => void, write: (pcm: Buffer) => void, end: () => void, stop: () => void, onIdle?: (fn: () => void) => any },
 *   duck: { down: () => Promise<void>, up: () => Promise<void> },
 *   missed: { add: (e: { text: string, conversation: string }) => void },
 *   busy: () => boolean, log?: { info: Function, warn: Function }, refresh?: () => Promise<any>, freshMs?: number,
 *   pollMs?: number, maxWaitMs?: number, now?: () => number, duckWaitMs?: number, turnIdleMs?: number, graceMs?: number,
 * }} deps
 */
module.exports = function createNotices({ link, policyCtx, night, view, speaker, duck, missed, busy, log = { info() {}, warn() {} },
  refresh = null, freshMs = FRESH_MS, pollMs = 500, maxWaitMs = 60_000, now = Date.now, duckWaitMs = DUCK_WAIT_MS, turnIdleMs = TURN_IDLE_MS, graceMs = IDLE_GRACE_MS }) {
  /** @type {Map<string, Item>} */ const items = new Map();   // abiertos: los «miss», los de la cola y el activo
  /** @type {Item[]} */ let queue = [];
  /** @type {Item | null} */ let active = null;
  /** @type {string[]} */ const seen = [];
  /** @type {any} */ let pollT = null;
  /** @type {Promise<void>} */ let settled = Promise.resolve();   // la decisión del último aviso que llegó
  let stopped = false;

  /** @param {string} k @param {...any} a */
  function v(k, ...a) { try { /** @type {any} */ (view)[k](...a); } catch (e) { log.warn('avisos: vista con error', e); } }
  /** @param {'start' | 'write' | 'end' | 'stop'} k @param {any} [a] */
  function spk(k, a) { try { speaker[k](a); } catch (e) { log.warn('avisos: altavoz con error', e); } }
  const isBusy = () => { try { return !!busy(); } catch { return false; } };
  const voiceful = (/** @type {Item} */ it) => it.action === 'speak' || it.action === 'speak-duck';

  /** @param {string} id */
  function remember(id) { seen.push(id); if (seen.length > SEEN_MAX) seen.shift(); }

  /** La música vuelve como estaba (una vez por aviso). @param {Item} it */
  function duckUp(it) {
    if (!it.ducked) return;
    it.ducked = false;
    try { Promise.resolve(duck.up()).catch(e => log.warn('avisos: duck.up con error', e)); } catch (e) { log.warn('avisos: duck.up con error', e); }
  }
  /** Espera a `f()` como mucho `ms` (si tarda más o falla, se sigue igual). @param {() => Promise<any>} f @param {number} ms @param {string} what */
  function capped(f, ms, what) {
    /** @type {any} */ let t = null;
    const cap = new Promise(r => { t = setTimeout(r, ms); if (t.unref) t.unref(); });
    /** @type {Promise<void>} */ let p;
    try { p = Promise.resolve(f()); } catch (e) { p = Promise.reject(e); }
    p = p.catch(e => log.warn(`avisos: ${what} con error`, e));
    return Promise.race([p, cap]).finally(() => clearTimeout(t));
  }

  /** Reinicia el plazo sin eventos del aviso: al vencer, se da por acabado con lo que llegó. @param {Item} it */
  function touch(it) {
    clearTimeout(it.idleT);
    it.idleT = setTimeout(() => { if (items.get(it.id) === it && !it.ended) { log.warn(`avisos: ${it.id} sin eventos, se da por acabado`); onEnd(it); } }, turnIdleMs);
    if (it.idleT.unref) it.idleT.unref();
  }
  /** @param {Item} it */
  function drop(it) { clearTimeout(it.idleT); clearTimeout(it.endT); if (items.get(it.id) === it) items.delete(it.id); }

  /** La tarjeta, con el texto que haya (sin texto no se pinta: un aviso vacío no deja nada). @param {Item} it */
  function paint(it) {
    if (it.yielded || !it.text.trim()) return;
    if (!it.painted) { it.painted = true; v('turn', it.media === 1 ? 'island' : 'panel', { voice: false }); }
    v('fogar', it.text);
  }

  /** @param {Item} it @param {Buffer} pcm */
  function write(it, pcm) {
    if (!it.samples) it.first = now();
    it.samples += pcm.length >> 1;
    spk('write', pcm);
  }

  /** Abre la voz del aviso activo: (con música, la baja primero, con tope) arranca el altavoz y suelta lo guardado. @param {Item} it */
  function openVoice(it) {
    it.voice = 'opening';
    const go = () => {
      if (stopped || active !== it || it.voice !== 'opening') return;        // cortado o con error mientras bajaba la música
      if (isBusy()) { yieldView(it, 'la tele se ocupó'); return; }
      it.voice = 'on';
      spk('start');
      const held = it.pcm; it.pcm = []; it.bytes = 0;
      for (const b of held) write(it, b);
      if (it.ended) closeVoice(it);
    };
    if (it.action === 'speak-duck') { it.ducked = true; capped(() => duck.down(), duckWaitMs, 'duck.down').then(go); } else go();
  }

  /** Fin del turno con voz: el altavoz vacía lo que le queda y avisa con onIdle (si no, por tiempo). @param {Item} it */
  function closeVoice(it) {
    it.voice = 'ending';
    spk('end');
    clearTimeout(it.endT);
    it.endT = setTimeout(() => { if (active === it) finish(it); }, Math.max(0, it.first + it.samples / RATE_MS - now()) + graceMs);
    if (it.endT.unref) it.endT.unref();
  }

  /** El aviso activo termina: la música vuelve, la tarjeta se da por terminada y pasa el siguiente. @param {Item} it */
  function finish(it) {
    drop(it);
    it.voice = null;
    duckUp(it);
    if (!it.yielded && isBusy()) it.yielded = true;     // un turno propio ya tiene la vista: su done no es nuestro
    if (it.painted && !it.yielded) v('done');
    if (active === it) active = null;
    pump();
  }

  /** El aviso sigue solo como tarjeta: lo que quede de su audio ya no suena y la música vuelve. @param {Item} it */
  function mute(it) { it.voice = null; it.action = 'card'; it.pcm = []; it.bytes = 0; duckUp(it); }

  /** Un turno propio tiene ya la tele: el aviso activo cede (sin tocar la vista ni el altavoz, que son del turno propio),
   *  la música vuelve, el resto de su turno se ignora y pasa el siguiente cuando la tele quede libre.
   *  @param {Item} it @param {string} why */
  function yieldView(it, why) {
    it.yielded = true; it.ended = true;
    mute(it);
    log.info(`avisos: ${it.id} cede la tele (${why})`);
    finish(it);
  }

  /** Corta el aviso activo sin dejar nada a medias (turn_error, stop). @param {Item} it */
  function abort(it) {
    const sounding = it.voice === 'on' || it.voice === 'ending';
    it.voice = null;                                     // antes del stop: su onIdle ya no es de este aviso
    if (sounding) spk('stop');
    duckUp(it);
  }

  /** El altavoz acabó (vació tras end) o lo cortó alguien (un turno propio: silence → stop). */
  function onSpeakerIdle() {
    const it = active;
    if (stopped || !it) return;
    if (it.voice === 'ending') finish(it);
    else if (it.voice === 'on') yieldView(it, 'voz cortada');   // un turno propio cogió el altavoz (silence → stop)
  }

  /** Qué dice la política ahora (null si no se puede leer el estado de la tele). @param {boolean} timer @returns {{ action: Action, media: number } | null} */
  function decide(timer) {
    try { const s = policyCtx(); return { action: noticePolicy({ ...s, night, timer }), media: s.media }; }
    catch (e) { log.warn('avisos: no se pudo leer el estado de la tele', e); return null; }
  }

  /** Un aviso «miss» acabado: a «sin ver» (si tiene texto). @param {Item} it */
  function toMissed(it) {
    drop(it);
    const text = it.text.trim();
    if (text && !it.saved) { missed.add({ text, conversation: it.conversation }); log.info(`avisos: ${it.id} a «sin ver»`); }
  }

  /** El aviso que esperó en la cola, justo antes de salir: se vuelve a decidir con la tele de ahora. Devuelve false si ya
   *  no sale (va a «sin ver», o es de otro aparato y Fogar TV ya no está delante). @param {Item} it */
  function redecide(it) {
    const d = decide(it.timer);
    if (!d) return true;                                 // sin foto nueva: lo decidido al llegar
    let action = d.action;
    if (it.peer && action !== 'miss') action = 'card';
    if (it.action === 'card' && action !== 'miss') action = 'card';   // su audio no se guardó: no puede pasar a hablar
    it.media = d.media;
    if (action !== it.action) log.info(`avisos: ${it.id} → ${action} al salir de la cola`);
    if (action === 'miss') {
      it.action = 'miss'; it.pcm = []; it.bytes = 0;
      if (it.peer) drop(it);                             // otro aparato: nunca a «sin ver»
      else if (it.ended) toMissed(it);                   // si no, en su turn_end, como un «miss» desde el principio
      return false;
    }
    if (action === 'card') { it.pcm = []; it.bytes = 0; }
    it.action = action;
    return true;
  }

  /** Pasa el siguiente de la cola si la tele está libre; si no, se vuelve a mirar en pollMs. */
  function pump() {
    clearTimeout(pollT); pollT = null;
    while (!stopped && !active && queue.length) {
      const it = queue[0];
      if (voiceful(it) && !it.timer && now() - it.at >= maxWaitMs) {  // demasiado tarde para hablar: solo tarjeta
        it.action = 'card'; it.pcm = []; it.bytes = 0;
        log.info(`avisos: ${it.id} esperó demasiado, sale sin voz`);
      }
      if (isBusy()) { pollT = setTimeout(pump, pollMs); if (pollT.unref) pollT.unref(); return; }
      queue.shift();
      if (it.queued && !redecide(it)) continue;
      active = it;
      paint(it);
      if (voiceful(it) && it.pcm.length) openVoice(it);
      if (it.ended && active === it && it.voice !== 'opening') endActive(it);
    }
  }

  /** turn_end (o plazo vencido) del aviso activo. @param {Item} it */
  function endActive(it) {
    if (it.voice === 'on') closeVoice(it);
    else if (it.voice !== 'opening' && it.voice !== 'ending') finish(it);   // 'opening': lo cierra openVoice al arrancar
  }

  /** @param {Item} it */
  function onEnd(it) {
    it.ended = true;
    clearTimeout(it.idleT);
    if (it.deciding) return;                             // se trata al decidir
    if (it.action === 'miss') { toMissed(it); return; }
    if (active === it) endActive(it);
    else pump();                                         // en la cola: se trata al llegarle el turno
  }

  /** @param {any} ev */
  function onStart(ev) {
    const id = String(ev.turnId || '');
    if (!id || seen.includes(id)) return;
    const by = ev.by;
    if (by && by.self === true) { remember(id); return; }          // este mismo aparato: ya llegó por el WebSocket
    const push = ev.origin === 'push';
    const conv = link.conversation();
    const peer = !push && !!by && by.self === false && !!conv && ev.conversation === conv;
    if (!push && !peer) return;
    admit({ id, conversation: typeof ev.conversation === 'string' ? ev.conversation : '', peer });
  }

  /** Un aviso nuevo: se apunta ya (lo que llegue de él se guarda), se mira la tele de verdad (con tope) y se decide qué
   *  hacer con él. Sin `refresh`, se decide al momento.
   *  @param {{ id: string, conversation: string, peer: boolean, saved?: boolean, timer?: boolean }} o @returns {Item} */
  function admit({ id, conversation, peer, saved = false, timer = false }) {
    remember(id);
    /** @type {Item} */
    const it = { id, conversation, action: 'miss', media: 0, text: '', pcm: [], bytes: 0,
      at: now(), ended: false, painted: false, voice: null, ducked: false, samples: 0, first: 0, idleT: null, endT: null, yielded: false,
      peer, queued: false, saved, timer, deciding: true, ready: Promise.resolve() };
    items.set(id, it);
    touch(it);
    if (!refresh) settle(it);
    else {   // en orden de llegada aunque una lectura acabe antes que la del aviso anterior
      it.ready = Promise.all([capped(refresh, freshMs, 'lectura de la tele'), settled]).then(() => settle(it))
        .catch(e => log.warn('avisos: no se pudo decidir', e));
      settled = it.ready;
    }
    return it;
  }

  /** Decide con la foto de ahora qué hace el aviso y lo pone en la cola (o a «sin ver»). @param {Item} it */
  function settle(it) {
    it.deciding = false;
    if (stopped || items.get(it.id) !== it) return;      // quitado mientras se leía la tele (turn_error, close, stop)
    const d = decide(it.timer);
    /** @type {Action} */ let action = d ? d.action : 'miss';
    if (it.peer) {                                       // otro aparato: solo texto y solo si Fogar TV está delante
      if (action === 'miss') { drop(it); it.ended = true; return; }
      action = 'card';
    }
    it.action = action; it.media = d ? d.media : 0;
    if (!voiceful(it)) { it.pcm = []; it.bytes = 0; }
    log.info(`avisos: ${it.saved ? 'aviso guardado' : it.peer ? 'turno de otro aparato' : 'aviso'} ${it.id} → ${action}`);
    if (action === 'miss') { if (it.ended) toMissed(it); return; }
    queue.push(it); pump();
    if (queue.includes(it)) it.queued = true;            // espera: al salir se vuelve a decidir (si no, ya se decidió ahora)
  }

  /** Quita un aviso sin dejar nada a medias: lo que suene se corta y su tarjeta se va. @param {Item} it */
  function remove(it) {
    drop(it);
    it.ended = true;
    queue = queue.filter(x => x !== it);
    if (active !== it) return;
    if (isBusy()) it.yielded = true;                     // la tele ya es de un turno propio: ni su vista ni su voz se tocan
    if (it.yielded) { it.voice = null; duckUp(it); } else abort(it);
    if (it.painted && !it.yielded) v('done');
    active = null;
    pump();
  }

  /** Un aviso guardado del gateway: la misma cola y las mismas reglas. La voz se pide con la tarjeta ya puesta (o en la cola).
   *  @param {{ id: string, conversation: string, text: string, timer: boolean, silent: boolean, voice: () => AsyncIterable<Buffer> }} n */
  async function say({ id, conversation, text, timer, silent, voice }) {
    const turnId = 'n:' + id;
    if (stopped || seen.includes(turnId)) return;
    const it = admit({ id: turnId, conversation, peer: silent, saved: true, timer: timer && !silent });
    await it.ready;                                      // hay que saber si habla antes de pedir la voz
    if (it.ended && items.get(turnId) !== it) return;    // otro aparato sin Fogar TV delante, o quitado mientras
    onEvent({ type: 'token', turnId, text });
    if (voiceful(it)) {
      try {
        for await (const pcm of voice()) { if (it.ended || stopped) break; onEvent({ type: 'audio', turnId, pcm }); }
      } catch (e) { log.warn('avisos: voz con error', e); }
    }
    onEvent({ type: 'turn_end', turnId });
  }

  /** @param {any} ev */
  function onEvent(ev) {
    if (stopped || !ev) return;
    if (ev.type === 'turn_start') return onStart(ev);
    const it = items.get(String(ev.turnId || ''));
    if (!it || it.ended) return;
    if (active === it && ['token', 'audio', 'turn_end', 'turn_error'].includes(ev.type) && isBusy()) return yieldView(it, 'turno propio');
    switch (ev.type) {
      case 'token':
        touch(it);
        it.text += String(ev.text || '');
        if (active === it) paint(it);
        return;
      case 'audio': {
        touch(it);
        if (!Buffer.isBuffer(ev.pcm) || !ev.pcm.length) return;
        if (it.deciding) { if (it.bytes + ev.pcm.length <= MAX_BUFFER) { it.pcm.push(ev.pcm); it.bytes += ev.pcm.length; } return; }
        if (!voiceful(it)) return;
        if (active === it) {
          if (it.voice === 'on') write(it, ev.pcm);
          else if (it.voice === null) { it.pcm.push(ev.pcm); openVoice(it); }
          else if (it.voice === 'opening') it.pcm.push(ev.pcm);
        } else if (it.bytes + ev.pcm.length <= MAX_BUFFER) { it.pcm.push(ev.pcm); it.bytes += ev.pcm.length; }
        return;
      }
      case 'turn_end': return onEnd(it);
      case 'turn_error':
        log.warn(`avisos: ${it.id} con error`);
        remove(it);
        return;
      default: return;
    }
  }

  const offEvents = link.onEvents(onEvent);
  const offIdle = typeof speaker.onIdle === 'function' ? speaker.onIdle(onSpeakerIdle) : null;

  return {
    say,
    /** Alguien atendió ese aviso guardado: aquí se calla y se quita. @param {string} id */
    close(id) { const it = items.get('n:' + id); if (it) remove(it); },
    /** Deja de escuchar; lo que sonara se corta y la música vuelve. */
    stop() {
      if (stopped) return;
      const it = active;
      if (it) abort(it);
      stopped = true;
      clearTimeout(pollT); pollT = null;
      for (const x of items.values()) { clearTimeout(x.idleT); clearTimeout(x.endT); }
      items.clear(); queue = []; active = null;
      try { offEvents(); } catch {}
      if (typeof offIdle === 'function') try { offIdle(); } catch {}
    },
  };
};

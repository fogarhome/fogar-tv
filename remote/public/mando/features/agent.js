// Hablar con Fogar (v3): un velo con luces sobre el mando. Lo que se escribe (o se dicta con el micrófono del teclado) va
// al Fogar Gateway; la frase entra palabra a palabra, las luces crecen mientras piensa y la respuesta se escribe en directo
// por el WebSocket (`talk`: partial y final de la voz, token con lo acumulado, done, error, stopped, hidden).
// «Parar» mientras piensa, escribe o la respuesta suena (en la tele o aquí: hasta `silent`); «Quitar de la tele» tras la
// respuesta, ya en silencio, mientras la tele aún la enseña (hasta `hidden`; si no sonó en la tele, como mucho QUIT_MS).
// Mientras la tele enseña la conversación, su formato (panel o píldora) se cambia desde aquí: ver talkform.js (`form`).
// Con voz (`voice` de talk.js, suene aquí o en la tele), la respuesta sale frase a frase al ritmo de la voz y lo dicho se
// ilumina (un rAF solo mientras hay voz); la cabeza es la del reproductor si suena aquí. Al acabar (`voice` end), al
// pararse o con un error, todo a la vista.
import { $, el } from '../core/dom.js';
import { cmd, rpc, onWs } from '../core/api.js';
import { on } from '../core/store.js';
import { buzz } from '../ui/haptics.js';
import { openSheet, closeSheet, isOpen } from '../ui/sheets.js';
import { voice, audioCtx, ensureAudioCtx, outSel, interruptOn, latchedNow } from './voice.js';
import { createPcmPlayer } from './pcm-player.js';
import { talkForm } from './talkform.js';
import { lineInit, lineStage, lineWake } from './linea.js';
import { agoLabel } from './recents.js';

const QUIT_MS = 5000;                                   // lo que tarda la tele en quitar la respuesta cuando no sonó allí
const STOPPED = 'Parado.';
/** La voz de la respuesta cuando es «en el móvil»: va sobre el AudioContext de voice.js. */
const player = createPcmPlayer(() => audioCtx() || ensureAudioCtx(), () => acts());
let mic = false;                                        // true: la línea graba (hay micrófono y HTTPS)
let out = 'tv';                                         // dónde suena la respuesta en curso
let quit = false, quitT = 0;                            // «Quitar de la tele» disponible (la tele aún enseña la respuesta)
let talking = false;                                    // Fogar responde con voz (del primer token a `silent`, `stopped` o `error`)
let asked = 0;                                          // número de la pregunta: el resultado de una ya sustituida no se pinta
let lastAsk = '', retry = false;                         // la última pregunta en texto (escrita o ya transcrita) y si se ofrece repetirla
/** La voz sincronizada de la respuesta en curso (`at`: cuándo llegó, para avanzar la cabeza) o null.
 *  @type {{ anchors: [number, number][], rate: number, head: number, upto: number, at: number } | null} */
let vox = null;
let voxText = '', voxSaid = 0, voxRaf = 0;              // la respuesta acumulada, el carácter dicho (no retrocede) y el rAF
let voxShown = '';                                      // lo pintado (palabras y dichas): si no cambia, el DOM no se toca
const SENTENCE_END = /[.!?…:]["'»)\]]*$/;              // palabra que cierra frase (como en la tele)
// la cabecera de Fogar (A3): mientras se habla con el micro del pulgar, escucha ahí mismo y dice lo que va entendiendo
const HEAD = { t: 'Dime qué quieres ver', s: 'Habla o escribe', rec: 'Te escucho' };
/** La pista mientras escucha: al mantener, se envía al soltar; en modo de toque, con otro toque. */
const sendHint = (sep = ' · ') => 'Te escucho' + sep + (latchedNow() ? 'toca para enviar' : 'suelta para enviar');
let headT = 0;                                          // vuelta de la cabecera a su frase tras la respuesta o un error
/** Con micrófono la hoja no se abre nunca: se habla con el micro o la cabecera y todo se cuenta en la cabecera, sin tapar el
 *  mando. Sin micrófono (http), la hoja es la única forma de escribirle. */
const inHead = () => mic && !isOpen('agS');

/** Carácter dicho en el ms `t` de audio (copia de charAt de src/features/voice-sync.js).
 *  @param {[number, number][]} a @param {number} rate @param {number} t @param {number} len */
export function spokenAt(a, rate, t, len) {
  if (!a.length || t < a[0][0]) return 0;
  let i = a.length - 1;
  while (i > 0 && a[i][0] > t) i--;
  const [t1, c1] = a[i], nx = a[i + 1];
  const c = nx ? (nx[0] > t1 ? c1 + (nx[1] - c1) * (t - t1) / (nx[0] - t1) : nx[1]) : c1 + (t - t1) / rate;
  return Math.max(0, Math.min(len, c));
}
/** Con `c` caracteres dichos: las palabras a la vista (hasta el fin de la frase en curso) y cuántas ya dichas.
 *  @param {string} text @param {number} c @returns {{ words: string[], said: number }} */
export function voiceWords(text, c) {
  const ws = [...text.matchAll(/\S+/g)];
  let k = 0;
  while (k < ws.length && ws[k].index <= c) k++;         // palabras ya empezadas
  let vis = Math.min(Math.max(1, k), ws.length);
  while (vis < ws.length && !SENTENCE_END.test(ws[vis - 1][0])) vis++;
  let said = 0;
  while (said < vis && ws[said].index + ws[said][0].length <= c) said++;
  return { words: ws.slice(0, vis).map(m => m[0]), said };
}

/** Los botones de la respuesta: Parar, Quitar de la tele y, tras un error, Reintentar. */
function acts() {
  const st = $('#agS').dataset.st, playing = player.playing();
  $('#agRetry').hidden = !(retry && st === 'idle');
  $('#agStop').hidden = !(st === 'wait' || talking || playing);
  $('#agHide').hidden = !(quit && st === 'done' && !talking && !playing);
}
/** Si no sonó en la tele, el botón se va solo a los QUIT_MS (lo que tarda la tele en quitarla tras el audio). */
function armQuit() {
  clearTimeout(quitT);
  if (out !== 'tv') quitT = setTimeout(() => { quit = false; acts(); }, QUIT_MS);
}
function noQuit() { clearTimeout(quitT); quit = false; }
/** Para lo que suene en el móvil si toca: al interrumpir, o si no hay nada sonando. */
function cut() { if (interruptOn() || !player.playing()) player.stop(); }

/** La cabecera: escucha (con lo entendido), piensa, dice la respuesta o el error; `rest` en ms, vuelve sola a su frase.
 *  @param {string} t @param {string} s @param {{ on?: boolean, rest?: number }} [o] */
function headSay(t, s, { on = false, rest = 0 } = {}) {
  clearTimeout(headT);
  document.documentElement.classList.toggle('escucha', on);
  $('#fT').textContent = t; $('#fS').textContent = s;
  if (rest) headT = setTimeout(headRest, rest);
}
function headRest() { headSay(HEAD.t, HEAD.s); }
/** Lo que dice la cabecera en cada estado (solo sin hoja). @param {string} st */
function headStage(st) {
  if (st === 'rec') headSay(HEAD.rec, sendHint(), { on: true });
  else if (st === 'wait') headSay(voxText || lastAsk || 'Un momento', voxText ? 'Fogar' : 'Pensando…');
  else if (st === 'done') headSay(voxText || 'Ya está', 'Fogar', { rest: 12000 });
  else if (document.documentElement.classList.contains('escucha')) headRest();
}
/** Estado de la vista: 'idle' (pídeme algo), 'rec' (grabando con la línea), 'wait' (un momento) o 'done' (respuesta). */
function stage(st) {
  const S = $('#agS');
  S.dataset.st = st;
  lineStage(st);
  if (inHead()) headStage(st); else if (st !== 'idle') document.documentElement.classList.remove('escucha');
  $('#shade').classList.toggle('think', st === 'wait' || st === 'rec');
  $('#agSt').textContent = st === 'wait' ? 'Un momento' : st === 'done' ? 'Fogar' : st === 'rec' ? sendHint('… ') : 'Pídeme algo';   // en reposo nadie escucha todavía
  if (st !== 'done') noQuit();
  acts();
}
/* la frase entra palabra a palabra (el retraso de cada una va en --i; con movimiento reducido, todas a la vez) */
function said(text) {
  const q = $('#agQ'); q.textContent = '';
  text.split(/\s+/).filter(Boolean).forEach((w, i) => { const s = el('span', 'w', w); s.style.setProperty('--i', String(i)); q.append(s, ' '); });
  void q.offsetWidth;
  q.classList.remove('said'); requestAnimationFrame(() => q.classList.add('said'));
}
/** Voz de talk.js: guarda las anclas y la cabeza (y cuándo llegaron) y pinta mientras dure. @param {any} j */
function onVoice(j) {
  if (j.end) { voiceEnd(true); return; }
  if (!Array.isArray(j.anchors) || ![j.rate, j.head, j.upto].every(Number.isFinite) || !(j.rate > 0)) return;
  vox = { anchors: j.anchors.filter(a => Array.isArray(a) && a.length === 2 && a.every(Number.isFinite)), rate: j.rate, head: j.head, upto: j.upto, at: performance.now() };
  if (!voxRaf) voxRaf = requestAnimationFrame(voiceFrame);
}
function voiceFrame() { voxRaf = 0; if (!vox) return; paintVoice(); voxRaf = requestAnimationFrame(voiceFrame); }
/** La respuesta al ritmo de la voz: hasta que arranca, sigue «Pensando»; solo se toca el DOM si cambia algo. */
function paintVoice() {
  const v = vox, rep = $('#rep');
  const head = out === 'phone' ? player.pos() : Math.min(v.head + performance.now() - v.at, v.upto);
  if (!v.anchors.length || head < v.anchors[0][0] || !voxText) return;
  voxSaid = Math.max(voxSaid, spokenAt(v.anchors, v.rate, head, voxText.length));
  const { words, said } = voiceWords(voxText, voxSaid);
  const key = said + '|' + words.join(' ');
  if (key === voxShown && rep.dataset.voice !== undefined) return;
  voxShown = key;
  if (rep.dataset.voice === undefined) { rep.className = 'rep'; rep.textContent = ''; rep.dataset.voice = ''; }
  const spans = [...rep.querySelectorAll('.vw')];
  while (spans.length > words.length) { const sp = spans.pop(); if (sp.nextSibling) sp.nextSibling.remove(); sp.remove(); }
  words.forEach((w, i) => {
    let sp = spans[i];
    if (!sp) { sp = el('span', 'vw'); rep.append(sp, ' '); }   // el espacio deja partir la línea entre palabras
    if (sp.textContent !== w) sp.textContent = w;
    sp.classList.toggle('said', i < said);
  });
}
/** Se acaba la voz: con `show`, la respuesta entera como siempre (sin tenue). @param {boolean} show */
function voiceEnd(show) {
  const was = !!vox;
  vox = null; cancelAnimationFrame(voxRaf); voxRaf = 0; voxSaid = 0; voxShown = '';
  const rep = $('#rep');
  if (rep.dataset.voice !== undefined) delete rep.dataset.voice;
  if (was && show && voxText) { rep.className = 'rep'; rep.textContent = voxText; }
}
/** Un error de Fogar (en rojo, que no parezca una respuesta); `again`: se ofrece repetir la última pregunta, si la hay.
 *  @param {string} msg @param {boolean} [again] */
function fail(msg, again = true) {
  const rep = $('#rep'); rep.className = 'rep err'; rep.textContent = msg;
  retry = again && !!lastAsk;
  stage('idle');
  if (inHead()) headSay(msg, 'Toca el micro para volver a intentarlo', { rest: 10000 });
}
/** Pregunta nueva: la voz y el texto de la anterior ya no cuentan. */
function voiceReset() { voiceEnd(false); voxText = ''; }

function ask(text) {
  cut();
  voiceReset();
  lastAsk = text; retry = false;
  out = outSel();
  if (out === 'phone') ensureAudioCtx();                // dentro del gesto (iOS); el audio llega después
  said(text);
  const rep = $('#rep'); rep.className = 'rep wait'; rep.textContent = 'Pensando';
  stage('wait');
  // el permiso, un texto vacío o BUSY se contestan por aquí (no hay turno, así que no habrá evento talk)
  talking = false;                                      // la voz de la anterior ya no cuenta: vuelve con el primer token
  const me = ++asked;
  rpc({ t: 'ask', text, out, interrupt: interruptOn() }).then(r => {
    if (me !== asked) return;                           // la sustituyó otra (p. ej. al interrumpir): su «Parado.» no va encima
    if (r && r.error && r.error !== 'sin respuesta' && $('#agS').dataset.st === 'wait') fail(r.error);
  });
}
function onTalk(j) {
  if (j.ev === 'form') { talkForm.got(j); return; }   // el formato de la conversación en la tele (y si se puede cambiar)
  const rep = $('#rep');
  // la parcial es la frase acumulada mientras se habla: sustituye sin animar (las palabras animadas, para la final)
  if (j.ev === 'partial') {
    const q = $('#agQ'); q.classList.remove('said'); q.textContent = j.text || '';
    if (inHead() && document.documentElement.classList.contains('escucha')) headSay(j.text || HEAD.rec, sendHint(), { on: true });
    return;
  }
  if (j.ev === 'final') { player.stop(); said(j.text || ''); lastAsk = j.text || ''; if (inHead() && $('#agS').dataset.st === 'wait') headStage('wait'); return; }   // los frames de la respuesta anterior ya no valen; si falla, se repite por escrito
  if (j.ev === 'voice') { onVoice(j); return; }
  // la respuesta acumulada, en directo (con voz, la pinta la voz)
  if (j.ev === 'token') { talking = out !== 'none'; voxText = j.text || ''; if (!vox) { rep.className = 'rep'; rep.textContent = voxText; } stage('wait'); return; }
  if (j.ev === 'done') {
    voxText = j.reply || '';
    if (!vox) { rep.className = 'rep'; rep.textContent = j.reply || 'No he recibido respuesta.'; }   // con voz, sigue a su ritmo
    buzz(12);
    quit = true; stage('done'); if (!talking) armQuit(); acts();
    return;
  }
  if (j.ev === 'silent') { talking = false; if (quit) armQuit(); acts(); return; }   // Fogar dejó de hablar
  if (j.ev === 'error') { talking = false; voiceReset(); player.stop(); voice.abort(); fail(j.error || 'Fogar no está disponible.'); return; }
  // el turno se paró (aquí o desde otro móvil): el audio se corta; si estaba pensando, «Parado.» (grabando otra frase, nada más)
  if (j.ev === 'stopped') {
    talking = false; voiceEnd(true); player.stop(); noQuit();
    if ($('#agS').dataset.st === 'wait') { rep.className = 'rep'; rep.textContent = STOPPED; stage('idle'); }
    acts();
    return;
  }
  if (j.ev === 'hidden') { noQuit(); talkForm.got(null); acts(); }
}
/** Parar: el turno y el audio (aquí y en la tele) y la tele se limpia. */
function stop() {
  buzz(8); voiceEnd(true); player.stop(); noQuit(); talking = false;
  const me = ++asked;
  const st = $('#agS').dataset.st;
  if (st === 'wait') { const rep = $('#rep'); rep.className = 'rep'; rep.textContent = STOPPED; stage('idle'); }
  acts();
  rpc({ t: 'stop' }).then(r => { if (me === asked && r && r.error && r.error !== 'sin respuesta') fail(r.error, false); });   // con otra pregunta ya en vuelo, no la pisa
}

// ── avisos de Fogar que la tele no pudo enseñar (sin ver): un icono junto al acceso al agente, sin palabras; al tocarlo, la
// lista (texto y hora) con «Descartar»; los guardados del gateway (con `id`) llevan además «Hecho» y «Posponer 10 minutos». El estado de la tele trae solo `unseen` (booleano); el texto sale de la orden `missed`
let unseen = false, perm = '', guest = false;                         // hay avisos sin ver y el permiso del agente de este móvil
/** El indicador, solo con avisos y con permiso del agente (el resto del agente se oculta con P.agent === 'off').
 *  @param {boolean | undefined} un @param {string} [p] */
export function paintUnseen(un, p = perm) { $('#avI').hidden = !(un === true && p !== 'off' && !guest); }   // los avisos son de la casa: no para invitados
const NONE = 'Nada pendiente. Aquí saldrán los mensajes de Fogar que no viste.';
/** @type {string[]} */ let shown = [];                  // los guardados a la vista: «Descartar» no da por visto uno que llegó después
function emptyList(t) { const box = $('#avL'); box.textContent = ''; box.append(el('div', 'spEmpty', t)); $('#avSeen').hidden = true; }
let listed = 0;                                          // número de la petición de la lista: la respuesta de una ya sustituida no se pinta
/** La lista de avisos perdidos, del más nuevo al más viejo (como llega); el texto va con textContent. @param {typeof rpc} [call] */
export async function loadMissed(call = rpc) {
  const me = ++listed;
  shown = [];
  emptyList('Cargando…');
  /** @type {any} */ let r;
  try { r = await call({ t: 'missed', op: 'list' }); } catch { r = null; }
  if (me !== listed) return;
  if (!r || r.error) return emptyList((r && r.error) || 'No he podido cargar los avisos');
  const items = Array.isArray(r.items) ? r.items : [];
  if (!items.length) return emptyList(NONE);
  const box = $('#avL'); box.textContent = '';
  for (const it of items) {
    const row = el('div', 'spIt avIt'), tx = el('div', 'tx');
    tx.append(el('div', 'avT', String(it.text || '')), el('div', 'b', agoLabel(Number(it.at) || Date.now(), Date.now())));
    row.append(tx);
    if (it.id) { shown.push(it.id); row.append(savedActions(it.id, row, tx, call)); }
    box.append(row);
  }
  $('#avSeen').hidden = false;
}
/** Los dos botones de un aviso guardado. Si sale bien, se va su fila; si no, se dice en ella y se puede repetir.
 *  @param {string} id @param {HTMLElement} row @param {HTMLElement} tx @param {typeof rpc} call */
function savedActions(id, row, tx, call) {
  tx.id = 'av-' + id;
  const box = el('div', 'avA'), err = el('div', 'b avE');
  const btns = [['done', 'Hecho'], ['snooze', 'Posponer 10 minutos']].map(([op, label]) => {
    const b = /** @type {HTMLButtonElement} */ (el('button', 'bt', label));
    b.type = 'button';
    b.setAttribute('aria-describedby', tx.id);           // todos se llaman igual: de qué aviso es cada uno
    b.addEventListener('click', async () => {
      buzz(8);
      for (const x of btns) x.disabled = true;
      err.textContent = '';
      /** @type {any} */ let r;
      try { r = await call({ t: 'missed', op, notice: id }); } catch { r = null; }
      if (r && !r.error) {
        row.remove();
        shown = shown.filter(x => x !== id);
        if (!$('#avL').children.length) emptyList(NONE);
        ($('#avL .avA .bt') || $('#avL')).focus();        // la fila se ha ido con el foco
        return;
      }
      for (const x of btns) x.disabled = false;
      b.focus();
      err.textContent = (r && r.error) || 'No he podido avisar a Fogar. Prueba otra vez.';
    });
    return b;
  });
  box.append(...btns, err);
  return box;
}
/** «Descartar»: los marca vistos (el servidor avisa a todos los mandos y a la tele) y vacía la lista. @param {typeof rpc} [call] */
export async function discardMissed(call = rpc) {
  listed++;                                              // una lista que aún venga ya no se pinta encima
  /** @type {any} */ let r;
  try { r = await call({ t: 'missed', op: 'seen', ids: shown }); } catch { return emptyList('No he podido descartar los avisos'); }
  if (r && r.error) return emptyList(r.error);
  emptyList(NONE);
}

export const agent = {
  name: 'agent',
  msgs: { talk: onTalk },
  sheets: { avS: { open: () => loadMissed() }, agS: {
    open() {
      const agin = $('#agin'); agin.value = ''; if (!mic) agin.focus(); $('#shade').classList.add('vz');   // con micro, sin teclado encima dla línea
      headRest();
      if ($('#agS').dataset.st === 'wait') stage('wait');   // se cerró mientras pensaba: las luces siguen creciendo
      lineWake();                                            // la línea pasa de la cabecera a la hoja
    },
    close() { voice.close(); $('#shade').classList.remove('vz', 'think'); queueMicrotask(lineWake); },
  } },
  clicks: { ag: () => openSheet('agS'), av: () => openSheet('avS') },
  init() {
    on('state', st => { unseen = !!(st && st.unseen === true); paintUnseen(unseen); });
    on('me', j => { perm = (j && j.perms && j.perms.agent) || ''; guest = !!j && j.role === 'guest'; paintUnseen(unseen); });
    $('#avSeen').addEventListener('click', () => { buzz(8); discardMissed(); });
    const agin = $('#agin');
    stage('idle');
    talkForm.init();
    lineInit();
    agin.addEventListener('keydown', e => {
      if (e.key !== 'Enter' || e.isComposing) return;
      e.preventDefault(); const v = agin.value.trim();
      if (!v) return;
      agin.value = ''; ask(v);
    });
    // un error del micro se lee en la cabecera (con la hoja cerrada) o en la hoja
    const rep = (t, cls = '') => { if (cls === 'err') return fail(t, false); const r = $('#rep'); r.className = 'rep' + (cls ? ' ' + cls : ''); r.textContent = t; };
    onWs('bin', b => player.play(b));
    // latch: un toque corto pasa a modo de toque; si ya escucha, la pista cambia a «toca para enviar»
    mic = voice.init({ stage, said, rep, latch: () => { if ($('#agS').dataset.st === 'rec') stage('rec'); }, press: () => { cut(); voiceReset(); out = outSel(); asked++; talking = false; lastAsk = ''; retry = false; } });
    // el micro del pulgar y la cabecera: mantener (o tocar y otro toque para enviar) = la cabecera escucha, piensa y dice la
    // respuesta (que la tele enseña entera); el mando sigue a mano. Sin micrófono propio (http) siguen con data-click: la hoja.
    if (mic) {
      HEAD.s = 'Toca o mantén para hablar'; headRest();
      for (const [b, label] of [[$('#mic2'), 'Micrófono de Fogar'], [$('.fogar2'), 'Hablar con Fogar']]) {
        b.removeAttribute('data-click'); b.removeAttribute('data-a');
        b.setAttribute('aria-label', label + ': toca o mantén pulsado para hablar');
        voice.bind(b);
      }
    }
    $('#agStop').addEventListener('click', stop);
    $('#agRetry').addEventListener('click', () => { buzz(8); if (lastAsk) { ask(lastAsk); $('#agStop').focus(); } });   // se oculta: el foco pasa a Parar (sin sacar el teclado)
    $('#agHide').addEventListener('click', () => { buzz(7); noQuit(); acts(); cmd({ t: 'hide' }); });
    // sin micrófono propio (http): la línea enfoca el campo y el teclado del móvil trae el suyo
    if (!mic) $('#agOrb').addEventListener('click', () => { buzz(8); agin.focus(); });
    $('#agX').addEventListener('click', () => { buzz(7); closeSheet(); });
    $('#agC').addEventListener('click', e => {
      const b = /** @type {HTMLElement | null} */ (/** @type {Element} */ (e.target).closest('[data-ask]')); if (!b) return;
      buzz(8); ask(b.dataset.ask);
    });
  },
};

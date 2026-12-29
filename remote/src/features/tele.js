'use strict';
// @ts-check
// Capacidad «tele»: la tele Google TV por ADB. Sondea encendido, entrada y volumen (cada 3 s con mandos, 15 s sin ellos),
// da las órdenes power, src, channel y tvkey (sin permiso: también invitados) y aplica las reglas del diseño:
//   - al encenderse la tele (off → on, también con el mando original) va a Fogar TV una sola vez; si la encendimos
//     nosotros y aun así sale otra cosa (el lanzador llega después del am start), se vuelve a Fogar TV una vez;
//   - al apagar o pasar a Tele (por orden nuestra o con el mando original) se pausa lo que suena en Fogar TV, una vez;
//   - src con la tele apagada la enciende antes (fogar: el encendido ya va a Fogar TV; tv: encender y luego Tele);
//   - channel abre la TDT (encendiendo si hace falta, sin saltar a Fogar TV) y marca el número;
//   - las órdenes que necesitan la pantalla esperan antes a ver Fogar TV delante (ensureFogar, como mucho 6 s); nav e
//     inicio, con una lectura de hace nada en Fogar TV, van ya y la lectura a la vez (Fogar TV después, si hace falta).
const { TV_KEYS } = require('../tv/android-tv');

const WATCHED_MS = 3000, IDLE_MS = 15000;
const FRESH_MS = WATCHED_MS + 1000; // lectura «reciente»: la del sondeo con mandos (cada 3 s, más lo que tarda) siempre lo es
const ENSURE_MS = 6000, ENSURE_STEP_MS = 500;
const QUIET_KEYS = new Set(['up', 'down', 'left', 'right', 'ok']); // la cruceta va a ráfagas: sin lectura tras cada una
// shortcut: espera fija a que la TDT esté delante antes de marcar (en la prueba bastaron 3 s); bajarla si sobra en la tele
const TDT_MS = 2000;
const OWN_PAUSE_MS = 30000; // la pausa de una orden propia vale para su apagado o paso a Tele si el sondeo lo ve en este tiempo
const sleep = ms => new Promise(r => setTimeout(r, ms));

// órdenes que ponen algo en pantalla: antes, Fogar TV delante (`t`, o `t:op` si solo cuenta esa op; buscar no enciende)
const SCREEN = new Set(['nav', 'home', 'youtube:play', 'present', 'show', 'netflix:open', 'netflix:play', 'idle:show']);
// las que no esperan a la lectura si la última dice Fogar TV: un vídeo o el escenario (con su tiempo) empezarían sin verse
// si la tele se apagó o pasó a Tele en ese hueco, y la pausa de ese cambio podría parar el vídeo recién puesto
const EAGER = new Set(['nav', 'home']);

/**
 * @param {{ tv: ReturnType<typeof import('../tv/android-tv').createAndroidTv>, state: any, broadcast: () => void,
 *           watched: () => boolean, pause: () => Promise<void>, onOff?: () => void, log: { info: (m: string) => void } }} o
 *   watched: ¿hay algún mando conectado?  pause: para el vídeo de la página y Spotify (los errores no cuentan)
 */
function createTele({ tv, state, broadcast, watched, pause, onOff, log }) {
  state.tv = { power: null, src: null };
  let lastPower = null; // último encendido conocido (sin null): de él sale el salto a Fogar TV
  let lastSrc = null;   // entrada en la última lectura encendida (null tras verla apagada): de ella sale el fogar → tv
  /** @type {false|'fogar'|'tv'} el encendido lo pedimos nosotros, con la entrada a la que va */
  let own = false;
  /** @type {null|'off'|'tv'} ya pausamos para este cambio (orden propia), hasta pausedUntil */
  let pausedFor = null, pausedUntil = 0;
  let readAt = -Infinity; // cuándo acabó la última lectura buena
  const quietPause = () => pause().catch(() => {});

  /** @param {boolean} [keep] si falla, se queda lo último que se sabe (la lectura suelta de un aviso) */
  async function read(keep = false) {
    const before = JSON.stringify([state.tv, state.vol, state.muted]);
    try {
      const s = await tv.status();
      readAt = Date.now();
      state.tv = { power: s.power, src: s.src };
      if (s.vol !== null) { state.vol = s.vol; state.muted = s.muted; }
    } catch { if (keep) return; state.tv = { power: null, src: null }; }
    const p = state.tv.power, src = state.tv.src;
    if (p !== null) {
      if (lastPower === 'off' && p === 'on' && !own) {
        log.info('tele: encendida, a Fogar TV');
        tv.toFogar().catch(() => {});
      }
      if (p === 'on' && own) {
        if (own === 'fogar' && src !== 'fogar') { log.info('tele: encendida pero no en Fogar TV, a Fogar TV'); tv.toFogar().catch(() => {}); }
        own = false;
      }
      const change = lastPower === 'on' && p === 'off' ? 'off' : p === 'on' && lastSrc === 'fogar' && src === 'tv' ? 'tv' : null;
      if (change === 'off') try { Promise.resolve(onOff?.()).catch(() => {}); } catch {}   // al apagar, el reposo vuelve a empezar de cero, la pausara quien la pausara
      if (change) {
        if (pausedFor === change && Date.now() < pausedUntil) pausedFor = null;
        else quietPause();   // sin await: la pausa puede tardar segundos y las lecturas van en cadena
      }
      lastPower = p;
      lastSrc = p === 'on' ? src : null;
    }
    if (JSON.stringify([state.tv, state.vol, state.muted]) !== before) broadcast();
  }
  // nunca dos lecturas a la vez, y cada una empieza después de lo que la pidió
  let chain = Promise.resolve();
  // un fallo fuera de la lectura (broadcast, log) no puede dejar la cadena rechazada: el sondeo se pararía
  const readNow = (keep = false) => (chain = chain.then(() => read(keep)).catch(() => {}));

  function tick() {
    readNow().finally(() => { setTimeout(tick, watched() ? WATCHED_MS : IDLE_MS).unref?.(); });
  }
  // apagada, o sin responder después de verla apagada (reposo profundo): hay que encenderla
  const asleep = () => state.tv.power === 'off' || (state.tv.power === null && lastPower === 'off');

  /** Hace `fn`, lee el estado al momento y devuelve la tele o el error. */
  async function act(/** @type {() => Promise<any>} */ fn, readAfter = true) {
    try { await fn(); } catch (e) {
      if (readAfter) await readNow();
      return { error: /** @type {Error} */ (e).message };
    }
    if (readAfter) await readNow();
    return { tv: state.tv };
  }
  /** Pausa ya, y el sondeo no vuelve a pausar cuando vea este cambio. */
  async function ownPause(/** @type {'off'|'tv'} */ change) {
    await quietPause();
    pausedFor = change; pausedUntil = Date.now() + OWN_PAUSE_MS;
  }
  /** @param {() => Promise<any>} fn */
  const undoPause = async fn => { try { await fn(); } catch (e) { pausedFor = null; throw e; } };

  /** @param {boolean} on */
  function power(on) {
    return act(async () => {
      if (!on) { await ownPause('off'); return undoPause(() => tv.power(false)); }
      own = 'fogar';
      try { await tv.power(true); } catch (e) { own = false; throw e; }
    });
  }
  /** @param {'fogar'|'tv'} s */
  function src(s) {
    return act(async () => {
      if (asleep()) {
        own = s;
        try { await tv.power(true, s); } catch (e) { own = false; throw e; }
      } else if (s === 'tv') { await ownPause('tv'); await undoPause(() => tv.toTv()); } else await tv.toFogar();
    });
  }

  /** Pone un canal de la TDT: enciende o deja Fogar TV si hace falta, abre la TDT y marca el número. @param {number} n */
  function channel(n) {
    return act(async () => {
      if (asleep()) {
        own = 'tv';
        try { await tv.power(true, 'tdt'); } catch (e) { own = false; throw e; }
      } else {
        if (state.tv.src === 'fogar') await ownPause('tv');
        await undoPause(() => tv.toTdt());
      }
      await sleep(TDT_MS);
      await tv.digits(n);
    });
  }

  /** Enciende o vuelve a Fogar TV si hace falta y espera a verlo (como mucho 6 s). */
  async function ensureFogar() {
    const ok = () => state.tv.power === 'on' && state.tv.src === 'fogar';
    if (ok()) return true;
    try {
      if (asleep()) { own = 'fogar'; await tv.power(true); } else if (state.tv.src === 'tv') await tv.toFogar();
    } catch { own = false; }
    for (const end = Date.now() + ENSURE_MS; Date.now() < end;) {
      await sleep(ENSURE_STEP_MS);
      await readNow();
      if (ok()) return true;
    }
    return false;
  }

  /**
   * Envuelve las órdenes que necesitan la pantalla: antes de su run, Fogar TV delante. La orden se hace igual si no llega.
   * @param {import('../transport/commands').Command[]} cmds
   * @param {Set<string>} types  `t` de la orden, o `t:op` si solo cuenta con esa op (p. ej. 'netflix:open')
   * @returns {import('../transport/commands').Command[]}
   */
  function withScreen(cmds, types) {
    return cmds.map(c => (types.has(c.t) || [...types].some(x => x.startsWith(c.t + ':')) ? { ...c, run: async (m, ctx) => {
      if (types.has(m.t) || types.has(m.t + ':' + m.op)) {
        // sin responder y sin haberla visto apagada no se espera: la orden va directa
        const front = async () => { if ((asleep() || state.tv.src === 'tv') && !(await ensureFogar())) log.info('tele: no llegó a Fogar TV a tiempo'); };
        // leída en Fogar TV hace nada: la orden va ya y la lectura a la vez; si dice apagada o Tele, Fogar TV después
        if (EAGER.has(m.t) && state.tv.power === 'on' && state.tv.src === 'fogar' && Date.now() - readAt < FRESH_MS) readNow().then(front).catch(() => {});
        else {
          await readNow();   // el estado guardado puede tener 15 s: la tele pudo apagarse con el mando original
          await front();
        }
      }
      return c.run(m, ctx);
    } } : c));
  }

  /** @type {import('../transport/commands').Command[]} */
  const commands = [
    { t: 'power', run: m => power(!!m.on) },
    { t: 'src', run: m => src(m.s === 'tv' ? 'tv' : 'fogar') },
    { t: 'channel', run: m => {
      const n = Number(m.n);
      if (!tv.hasTdt) return { error: 'falta la entrada de la TDT (TV_TDT)' };
      return Number.isInteger(n) && n >= 1 && n <= 9999 ? channel(n) : { error: 'canal no válido' };
    } },
    { t: 'tvkey', run: m => {
      const k = m.k;
      if (typeof k !== 'string' || !Object.hasOwn(TV_KEYS, k)) return { error: 'tecla no válida' };
      return act(() => tv.key(/** @type {keyof typeof TV_KEYS} */ (k)), !QUIET_KEYS.has(k));
    } },
  ];

  /** Lee la tele si la última lectura no es reciente (un aviso, antes de decidir si habla); si falla, no cambia nada. */
  const fresh = () => (Date.now() - readAt < FRESH_MS ? Promise.resolve() : readNow(true));
  return { start: tick, ensureFogar, withScreen, commands, fresh };
}

module.exports = Object.assign(createTele, { SCREEN });

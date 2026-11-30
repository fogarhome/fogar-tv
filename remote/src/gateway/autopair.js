'use strict';
// @ts-check
// La tele se empareja sola con el gateway de ESTE equipo (127.0.0.1) al arrancar, sin que un admin pulse nada.
// Solo si no hay clave (`unpaired`) y nadie la quitó a propósito: con una guardada, `revoked`, o en espera (`hold`: se
// olvidó desde el mando o un admin retiró la tele del gateway, también tras reiniciar) no toca nada; eso se rehace desde el mando.
// Nunca busca ni usa la tailnet: eso sigue siendo cosa del mando. Ni el código ni la clave van al log.

/**
 * @param {{ link: { info(): { status: string }, held(): boolean }, pairLocal: () => Promise<{ error: string, unreachable?: true } | object>,
 *   log: { info: Function }, retryMs?: number, maxMs?: number }} o
 *   retryMs/maxMs: cada cuánto se reintenta y hasta cuándo si el gateway local aún no escucha (arranca a la vez que la tele)
 */
function createAutoPair({ link, pairLocal, log, retryMs = 60_000, maxMs = 600_000 }) {
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  let gen = 0;                                  // cada start()/stop() lo sube: un tick de antes no reprograma nada
  /** @type {Promise<'paired'|'skipped'|'unreachable'|'failed'> | null} */
  let flight = null;                            // un solo emparejado a la vez: dos once() comparten el mismo
  /** @returns {Promise<'paired'|'skipped'|'unreachable'|'failed'>} */
  function once() {
    if (!flight) flight = run().finally(() => { flight = null; });
    return flight;
  }
  /** @returns {Promise<'paired'|'skipped'|'unreachable'|'failed'>} */
  async function run() {
    if (link.info().status !== 'unpaired' || link.held()) return 'skipped';
    let r;
    try { r = await pairLocal(); } catch { r = { error: 'x' }; }
    if (!('error' in r)) { log.info('gateway: emparejada con el gateway de este equipo'); return 'paired'; }
    if (r.unreachable) return 'unreachable';
    log.info('gateway: no se pudo emparejar sola con el gateway de este equipo (se puede hacer desde el mando)');
    return 'failed';
  }
  function start() {
    stop();
    const mine = gen;
    const t0 = Date.now();
    const tick = async () => {
      timer = null;
      const r = await once();
      if (r === 'unreachable' && mine === gen && Date.now() - t0 + retryMs <= maxMs) { timer = setTimeout(tick, retryMs); timer.unref?.(); }
    };
    tick();
  }
  function stop() { gen++; if (timer) clearTimeout(timer); timer = null; }
  return { once, start, stop };
}

module.exports = { createAutoPair };

'use strict';
// @ts-check
// La tele se empareja sola con el gateway de ESTE equipo (127.0.0.1) al arrancar, sin que un admin pulse nada.
// Solo si no hay clave (`unpaired`) y nadie la quitó a propósito: con una guardada, `revoked`, o en espera (`hold`: se
// olvidó desde el mando o un admin retiró la tele del gateway, también tras reiniciar) no toca nada; eso se rehace desde el mando.
// Tampoco con una dirección escrita a mano (TV_GATEWAY_URL o el mando): esa conexión es con otro gateway.
// Nunca busca ni usa la tailnet: eso sigue siendo cosa del mando. Ni el código ni la clave van al log; antes de emparejar
// deja una línea que dice con qué gateway y con qué nombre lo hace. Lo arranca server.js cuando ya escucha en 127.0.0.1
// (una segunda instancia que no puede escuchar no empareja nada).

/**
 * @param {{ link: { info(): { status: string }, held(): boolean, manual(): string },
 *   pairLocal: () => Promise<{ error: string, unreachable?: true } | object>,
 *   log: { info: Function, warn: Function }, port: number, name: string, retryMs?: number, maxMs?: number }} o
 *   port/name: el puerto del gateway de este equipo (TV_GATEWAY_PORT) y el nombre con el que se empareja (TV_NAME), para el log
 *   retryMs/maxMs: cada cuánto se reintenta y hasta cuándo si el gateway local aún no escucha (arranca a la vez que la tele)
 */
function createAutoPair({ link, pairLocal, log, port, name, retryMs = 60_000, maxMs = 600_000 }) {
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  let gen = 0;                                  // cada start()/stop() lo sube: un tick de antes no reprograma nada
  let announced = false;                        // la línea de «emparejando…», una vez (no en cada reintento)
  /** @type {Promise<'paired'|'skipped'|'unreachable'|'failed'> | null} */
  let flight = null;                            // un solo emparejado a la vez: dos once() comparten el mismo
  /** @returns {Promise<'paired'|'skipped'|'unreachable'|'failed'>} */
  function once() {
    if (!flight) flight = run().finally(() => { flight = null; });
    return flight;
  }
  /** @returns {Promise<'paired'|'skipped'|'unreachable'|'failed'>} */
  async function run() {
    if (link.info().status !== 'unpaired' || link.held() || link.manual()) return 'skipped';
    if (!announced) { announced = true; log.info(`gateway: sin clave; emparejando con el gateway de este equipo (127.0.0.1:${port}) como «${name}»`); }
    let r;
    try { r = await pairLocal(); }
    catch (e) {                                  // solo el código o el tipo del error: su mensaje podría llevar la salida de fogar-gw
      const err = /** @type {any} */ (e);
      log.warn(`gateway: el emparejado automático falló (${String((err && (err.code || err.name)) || 'error')}); se puede hacer desde el mando`);
      return 'failed';
    }
    if (!('error' in r)) { log.info('gateway: emparejada con el gateway de este equipo'); return 'paired'; }
    if (r.unreachable) return 'unreachable';
    log.info('gateway: no se pudo emparejar sola con el gateway de este equipo (se puede hacer desde el mando)');
    return 'failed';
  }
  function start() {
    stop();
    announced = false;
    const mine = gen;
    const t0 = Date.now();
    const tick = async () => {
      timer = null;
      const r = await once();
      if (r !== 'unreachable' || mine !== gen) return;
      if (Date.now() - t0 + retryMs <= maxMs) { timer = setTimeout(tick, retryMs); timer.unref?.(); }
      else log.info(`gateway: no hay gateway en este equipo (127.0.0.1:${port}); se deja de intentar emparejar sola (se puede hacer desde el mando)`);
    };
    tick();
  }
  function stop() { gen++; if (timer) clearTimeout(timer); timer = null; }
  return { once, start, stop };
}

module.exports = { createAutoPair };

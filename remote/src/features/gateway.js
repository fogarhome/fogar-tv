'use strict';
// @ts-check
// Conectar la tele con el Fogar Gateway desde el mando (solo admin): {t:'gateway', op}
//   status  estado de la conexión (sin clave)          check   lo comprueba ahora
//   find    busca gateways (a mano → este equipo → tailnet)
//   pair    {host, code, typed}: empareja con el código que enseña `fogar-gw pair` en el gateway
//   local   empareja con el gateway de este equipo sacando el código con `fogar-gw` (el mando avisa antes)
//   forget  olvida la clave
// Esto lo pide un admin desde el mando; la única excepción es el arranque (src/gateway/autopair.js), que usa `pairLocal`
// sin clave guardada y solo con el gateway de este equipo. La clave no sale nunca hacia el mando.
const discoverDefault = require('../gateway/discover');
const pairDefault = require('../gateway/pair');

/**
 * @param {{ link: ReturnType<typeof import('../gateway/link').createGatewayLink>, name: string, agent: string, port?: number, log: { info: Function },
 *   discover?: typeof discoverDefault, pair?: typeof pairDefault }} o
 *   port: el del gateway (TV_GATEWAY_PORT, 8004): donde se busca y el de una dirección escrita sin puerto
 */
function createGatewayFeature({ link, name, agent, port = discoverDefault.PORT, log, discover = discoverDefault, pair = pairDefault }) {
  /** @param {NonNullable<Awaited<ReturnType<typeof discoverDefault.probe>>>} g @param {string} code @param {boolean} manual */
  async function connect(g, code, manual) {
    const r = await pair.redeem({ http: g.http, code, name, installationId: link.installationId() });
    if ('error' in r) return r;
    log.info(`gateway: emparejada con ${r.name || g.name}`);
    await link.use({ url: g.ws, key: r.key, name: r.name || g.name, manual });
    return link.info();
  }

  /** Una sola a la vez (el arranque y la orden del mando comparten la misma): cada una sacaría un código y crearía un cliente.
   *  @type {Promise<any> | null} */
  let localFlight = null;
  /** Empareja con el gateway de este equipo sacando el código con `fogar-gw`; `unreachable`: no hay gateway local.
   *  @returns {Promise<{ error: string, unreachable?: true } | ReturnType<typeof link.info>>} */
  function pairLocal() {
    if (!localFlight) localFlight = pairLocalNow().finally(() => { localFlight = null; });
    return localFlight;
  }
  async function pairLocalNow() {
    const g = await discover.probe('127.0.0.1', { port });
    if (!g) return { error: 'No hay un gateway en este equipo', unreachable: true };
    const c = await pair.localCode({ name, agent });
    if ('error' in c) return c;
    return connect(g, c.code, false);
  }

  /** @param {any} m */
  async function run(m) {
    switch (m && m.op) {
      case 'status': return link.info();
      case 'check': await link.check(); return link.info();
      case 'find': {
        const r = await discover.find({ manual: link.manual(), port });
        return { manual: r.manual, found: r.found.map(g => ({ host: g.host, name: g.name, version: g.version, where: g.where })) };
      }
      case 'pair': {
        const typed = m.typed === true, host = String(m.host || '').trim().slice(0, 255) || link.manual();
        if (!host) return { error: 'Falta la dirección del gateway' };
        if (!pair.cleanCode(m.code)) return { error: 'El código son 6 cifras' };
        const g = await discover.probe(host, { port });
        if (!g) return { error: `No encuentro Fogar en ${discover.endpoints(host, port)?.host || host}${/^[a-z]+:\/\//i.test(host) ? '' : ' (si no usa https, escribe http:// delante)'}` };
        return connect(g, m.code, typed || !!link.manual());
      }
      case 'local': {
        const r = await pairLocal();
        if ('unreachable' in r) return { error: r.error }; // el mando no conoce `unreachable`
        return r;
      }
      case 'forget': link.forget(); return link.info();
      default: return { error: 'operación desconocida' };
    }
  }

  return {
    /** @type {import('../transport/commands').Command[]} */
    commands: [{ t: 'gateway', perm: 'admin', quiet: true, run }],
    pairLocal,
  };
}

module.exports = { createGatewayFeature };

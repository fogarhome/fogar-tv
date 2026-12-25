'use strict';
// @ts-check
// La conexión guardada con el Fogar Gateway (gateway.json en TV_STATE_DIR, 0600): a qué gateway y con qué clave.
// `manual`: la dirección la escribió alguien; entonces es la única que se usa (no se busca otra).
// `hold`: alguien quitó la conexión a propósito (se olvidó desde el mando o el gateway rechazó la clave): la tele no se
// vuelve a emparejar sola al arrancar (autopair.js); emparejar desde el mando lo quita.
// `installationId`: quién es esta tele para el gateway. Aleatorio, se crea una vez y no se borra al olvidar la conexión:
// con él, volver a emparejarla es la misma tele y no otra más. No es una credencial, pero no sale en el mando ni en el log.
const { randomBytes } = require('node:crypto');
const { createJsonStore } = require('../core/json-store');

/** @typedef {{ url: string, key: string, name: string, manual: boolean, hold: boolean, installationId: string }} GatewayConf */

const str = (/** @type {any} */ v, max = 512) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const isWs = (/** @type {string} */ u) => /^wss?:\/\/[^\s/]+/.test(u);

/** @param {any} raw @returns {GatewayConf} */
function sanitize(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const url = str(r.url);
  return { url: isWs(url) ? url : '', key: str(r.key), name: str(r.name, 80), manual: r.manual === true, hold: r.hold === true, installationId: /^[\w-]{32,128}$/.test(r.installationId) ? r.installationId : '' };
}

/** @param {string} file */
function createGatewayStore(file) {
  const s = createJsonStore(file, { fallback: {}, sanitize });
  /** @param {Partial<GatewayConf>} patch */
  const save = patch => { const v = sanitize({ ...s.load(), ...patch }); s.save(v); return v; };
  return {
    file,
    /** @returns {GatewayConf} */
    load: () => s.load(),
    save,
    /** Se guarda antes de usarlo: si la respuesta del gateway se pierde, el reintento manda el mismo. */
    installationId: () => s.load().installationId || save({ installationId: randomBytes(32).toString('hex') }).installationId,
  };
}

module.exports = { createGatewayStore, sanitize };

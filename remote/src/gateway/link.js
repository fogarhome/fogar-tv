'use strict';
// @ts-check
// La conexión con el Fogar Gateway, en un solo sitio: a qué gateway, con qué clave y si funciona. Para talk.js es lo mismo que
// el cliente (ensure, send, audio, end, cancel, on, isReady, close); por debajo cambia de cliente al cambiar la clave
// (use/forget) sin reiniciar el servidor, y los que escuchan siguen enganchados.
// También es dueño de la segunda conexión, /events (los avisos): se abre siempre que haya clave y el estado no sea unpaired,
// revoked ni incompatible (también en unreachable y refused, para que la que se recupera no se cierre por el fallo del otro).
// El estado lo gobierna el WebSocket; de /events solo cuentan un 401 (revoked) y un 403 (refused), el resto se queda en info().events.
// Un /events que se para solo (403 o fallo) se suelta, y el siguiente cambio de estado del WebSocket abre otro.
// Estados: checking (aún sin comprobar), unpaired (sin clave), ok, unreachable (no responde; la clave se conserva),
// incompatible (el gateway habla otro protocolo: hay que actualizar la tele; la clave se conserva), refused (responde pero
// no deja usar el agente: lo arregla el admin del gateway) y revoked (rechazó la clave: se borra la
// guardada y queda en espera, `hold`). Comprobar no cambia nada; emparejar u olvidar, solo a petición. Una sesión que se cierra tras estar lista
// (el Gateway cierra las inactivas a los 5 min) no cambia el estado ni reconecta: lo hará el siguiente ensure().
const { createGatewayClient } = require('./client');
const { createEventsClient } = require('./events');
const { httpOf } = require('./discover');

/** @typedef {'checking'|'unpaired'|'ok'|'unreachable'|'refused'|'revoked'|'incompatible'} LinkStatus */

/**
 * @param {{ store: ReturnType<typeof import('./store').createGatewayStore>, envUrl?: string, envKey?: string, agent: string,
 *   log: { info: Function, warn: Function }, makeClient?: typeof createGatewayClient, makeEvents?: typeof createEventsClient, onChange?: (s: { status: LinkStatus, name: string }) => void,
 *   tools?: import('./events').Tools | null }} o
 *   tools: las herramientas que la tele ofrece al agente por /events (src/gateway/tools.js, #480)
 *   envUrl: TV_GATEWAY_URL (dirección escrita a mano en screen.env: manda sobre la guardada).
 *   envKey: TV_GATEWAY_KEY. shortcut: solo hasta que la tele se empareje con el gateway nuevo; después se quita.
 */
function createGatewayLink({ store, envUrl = '', envKey = '', agent, log, makeClient = createGatewayClient, makeEvents = createEventsClient, onChange = () => {}, tools = null }) {
  /** @type {ReturnType<typeof createGatewayClient> | null} */ let client = null;
  /** @type {LinkStatus} */ let status = 'checking';
  let key = '', name = '', fromStore = false, rejected = false, refused = false, incompatible = false;
  const subs = new Set(), evSubs = new Set();
  /** @type {ReturnType<typeof createEventsClient> | null} */ let events = null;

  /** @param {LinkStatus} s */
  function set(s) {
    if (s === status) return;
    status = s;
    log.info(`gateway: estado ${s}`);
    try { onChange({ status, name }); } catch (e) { log.warn('gateway: onChange con error', e); }
    syncEvents();
  }

  function stopEvents() { if (events) { const ev = events; events = null; ev.stop(); } }
  /** Suelta ese cliente de /events (si sigue siendo el vigente) sin abrir otro. @param {ReturnType<typeof createEventsClient>} ev */
  function dropEvents(ev) { if (ev === events) stopEvents(); }

  /** /events abierto o cerrado según la regla de arriba; un solo cliente por clave (rebuild lo cierra para crear otro). */
  function syncEvents() {
    const want = !!key && !!client && status !== 'unpaired' && status !== 'revoked' && status !== 'incompatible';
    if (!want) return stopEvents();
    if (events) return;
    /** @type {string} */ let base;
    try { base = httpOf(envUrl || store.load().url); } catch { return; }
    const ev = makeEvents({ base, key, log, tools });
    ev.on(e => {
      if (ev !== events) return;
      // un cliente que se para solo (403, fallo del bucle) se suelta sin reabrir en el acto: el siguiente cambio de
      // estado (p. ej. ensure() vuelve a ok) abre uno nuevo. set() antes de soltarlo, para que su syncEvents no reabra
      if (e.type === 'stopped') { dropEvents(ev); return; }
      if (e.type === 'rejected') onRejected();
      else if (e.type === 'refused') { log.warn('gateway: /events: el Gateway no deja usar el agente'); set('refused'); dropEvents(ev); }
      for (const fn of [...evSubs]) { try { fn(e); } catch (err) { log.warn('gateway: oyente de /events con error', err); } }
    });
    events = ev;
    ev.start();
  }

  /** Lo guardado (o screen.env) → cliente nuevo; el viejo se cierra. */
  function rebuild() {
    if (client) client.close();
    stopEvents();
    client = null; rejected = false; incompatible = false;
    const c = store.load();
    const url = envUrl || c.url;
    fromStore = !!c.key;
    key = c.key || envKey;
    name = c.name;
    if (!url || !key) return set('unpaired');
    const cl = makeClient({ url, key, agent, log });
    cl.on(ev => {
      if (cl !== client) return;
      if (ev.type === 'rejected') onRejected();
      else if (ev.type === 'incompatible') { incompatible = true; log.warn('gateway: el Gateway no entiende este protocolo; hay que actualizar la tele'); }
      else if (ev.type === 'refused') { refused = true; log.warn('gateway: el Gateway no deja usar el agente', ev.reason); }
      for (const fn of [...subs]) { try { fn(ev); } catch (e) { log.warn('gateway: oyente con error', e); } }
    });
    client = cl;
    set('checking');
    syncEvents();                                          // si el estado ya era checking, set() no lo hace
  }

  function onRejected() {
    rejected = true;
    log.warn('gateway: el Gateway rechazó la clave');
    if (fromStore) store.save({ key: '', hold: true });    // ya no vale: se borra (la de screen.env no se puede) y no se empareja sola
    set('revoked');
  }

  async function ensure() {
    const cl = client;
    if (!cl || rejected || incompatible) return false;
    let ok = false;
    refused = false;
    try { ok = await cl.ensure(); } catch (e) { log.warn('gateway: ensure con error', e); }
    if (cl !== client) return ok;
    if (ok) set('ok');
    else if (incompatible) set('incompatible');
    else if (!rejected) set(refused ? 'refused' : 'unreachable');
    if (rejected) { client = null; cl.close(); }           // sin clave que valga no se vuelve a intentar
    return ok;
  }

  /** Comprueba que la conexión funciona (abre la sesión si hace falta). */
  async function check() {
    if (incompatible) rebuild();                           // quizá ya se actualizó: se prueba con un cliente nuevo
    if (!client) return status;
    await ensure();
    return status;
  }

  /** Petición HTTP al gateway con la clave vigente; lanza sin clave o sin red. @param {string} path @param {{ method?: string, body?: any, timeoutMs?: number }} [o] */
  async function request(path, { method = 'GET', body, timeoutMs = 10_000 } = {}) {
    if (!key) throw new Error('sin clave');
    return fetch(httpOf(envUrl || store.load().url) + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { Authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }

  function manual() { if (envUrl) return envUrl; const c = store.load(); return c.manual ? c.url : ''; }

  rebuild();

  return {
    ensure,
    check,
    /** @param {Buffer} buf */ audio(buf) { if (client) client.audio(buf); },
    end() { if (client) client.end(); },
    cancel() { if (client) client.cancel(); },
    /** @param {string} text @param {'guest' | 'member' | 'admin'} [role] */ send(text, role) { if (client) client.send(text, role); },
    /** @param {(ev: any) => void} fn */ on(fn) { subs.add(fn); return () => { subs.delete(fn); }; },
    conversation: () => (client ? client.conversation() : null),
    isReady: () => !!client && client.isReady(),
    /** @param {(ev: any) => void} fn */ onEvents(fn) { evSubs.add(fn); return () => { evSubs.delete(fn); }; },
    close() { if (client) client.close(); },
    request,
    /** Emparejada: guarda la conexión nueva y cambia de cliente. @param {{ url: string, key: string, name?: string, manual?: boolean }} c */
    use(c) { store.save({ url: c.url, key: c.key, name: c.name || '', manual: !!c.manual, hold: false }); rebuild(); return check(); },
    /** Olvida la clave (la dirección escrita a mano se conserva) y deja la tele en espera: no se empareja sola al arrancar. */
    forget() { store.save({ key: '', name: '', hold: true }); rebuild(); },
    /** ¿Se quitó la conexión a propósito (olvidada o rechazada)? Entonces el emparejado automático no la rehace. */
    held: () => store.load().hold,
    installationId: () => store.installationId(),
    /** Lo que ven todos los mandos: nunca la clave ni la dirección. */
    status: () => ({ status, name }),
    /** Para el admin: además, el equipo y si la dirección se escribió a mano. */
    info() { const u = envUrl || store.load().url; let host = ''; try { host = u ? new URL(u).hostname : ''; } catch {} return { status, name, host, manual: !!manual(), events: events ? events.state() : 'off' }; },
    /** La dirección escrita a mano (screen.env o el mando), o ''. Si la hay, es la única que se usa. */
    manual,
    /** La clave vigente, para que el log la tache. */
    key: () => key,
  };
}

module.exports = { createGatewayLink };

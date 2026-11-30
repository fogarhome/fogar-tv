'use strict';
// @ts-check
// Apagado ordenado (SIGTERM: systemd, update.sh): para el emparejado automático y los avisos y, antes de salir, espera a
// que la música vuelva a su volumen (duck.up, que va en cola tras el de notices.stop) con un tope, para que un reinicio
// durante un aviso no deje Spotify a la cuarta parte. Un duck.up que no acaba nunca no retiene la salida más del tope.

const UP_CAP_MS = 1500;

/**
 * @param {{ autoPair: { stop(): void }, notices: { stop(): void }, duck: { up(): Promise<void> }, androidTv?: { close(): void } | null,
 *   exit: (code: number) => void, log?: { warn: Function }, capMs?: number }} o
 */
async function shutdown({ autoPair, notices, duck, androidTv, exit, log = { warn() {} }, capMs = UP_CAP_MS }) {
  autoPair.stop();
  notices.stop();                                  // pide duck.up() si un aviso tenía la música bajada
  /** @type {any} */ let t = null;
  try {
    const cap = new Promise(r => { t = setTimeout(r, capMs); if (t.unref) t.unref(); });
    await Promise.race([Promise.resolve().then(() => duck.up()), cap]);
  } catch (e) { log.warn('apagado: no se pudo subir la música', e instanceof Error ? e.message : String(e)); }
  finally { clearTimeout(t); }
  androidTv?.close();
  exit(0);
}

module.exports = { shutdown, UP_CAP_MS };

'use strict';
// @ts-check
// Bloqueo por intentos fallidos: `max` fallos de una clave (una IP, o una clave común a todos) en `ms` milisegundos la
// bloquean otros `ms`. Las claves viejas se olvidan: el mapa no crece sin límite aunque las claves las elija el cliente.

/**
 * @param {{ max?: number, ms?: number, now?: () => number }} [o]
 */
function createRateLimiter({ max = 5, ms = 60_000, now = Date.now } = {}) {
  /** @type {Map<string, { n: number, since: number, until: number }>} */
  const fails = new Map();
  let swept = 0;
  return {
    blocked: ip => (fails.get(ip)?.until || 0) > now(),
    fail(ip) {
      const t = now();
      if (fails.size > 1000 && t - swept > ms) {   // barrido de las claves viejas, como mucho una vez por ventana
        swept = t;
        for (const [k, v] of fails) if (v.until <= t && t - v.since > ms) fails.delete(k);
      }
      const f = fails.get(ip) || { n: 0, since: t, until: 0 };
      if (t - f.since > ms) { f.n = 0; f.since = t; }
      if (++f.n >= max) { f.n = 0; f.since = t; f.until = t + ms; }
      fails.set(ip, f);
    },
  };
}

module.exports = { createRateLimiter };

'use strict';
// @ts-check
// Capacidad «reposo»: la pantalla en reposo y las Live Activities. La lógica vive en remote/idle.js (reposo v2);
// aquí se le ponen sus órdenes, su ruta HTTP (carátulas) y su canal WebSocket, como al resto de capacidades.
const createIdleCore = require('../../idle');
const { send, isLocalTV } = require('../transport/http-util');
const { idleForGuest } = require('../auth/redact');

/** @param {Parameters<typeof createIdleCore>[0]} deps */
module.exports = function createIdle(deps) {
  const idle = createIdleCore(deps);
  return Object.assign(idle, {
    /** @type {import('../transport/commands').Command[]} */
    commands: [
      // Live Activities (el resto del escenario se registra desde src/features/stage.js)
      { t: 'activity', perm: 'stage', quiet: true, run: m => idle.activity(m) },
      // pantalla en reposo: verla y cambiarla (cambiarla, solo el administrador)
      // focus (A2): mover el foco del inicio y OK. OK sobre «Estabas viendo» retoma lo del dueño: no para invitados (como play_last)
      // Recientes (A3): lo del dueño, no para invitados; abrir pide lo mismo que abrir esa fuente a mano
      { t: 'idle', perm: (m, P, ctx) => {
        if (m.op === 'set' && !P.admin) return 'Solo el administrador';
        const guest = !!ctx && (ctx.asker || ctx.dev)?.role === 'guest', f = idle.focused() || '';
        const recent = ['recents', 'recent', 'forget'].includes(m.op) || (m.op === 'focus' && (m.k === 'up' || (m.k === 'ok' && f.startsWith('r:'))));
        if (recent && guest) return 'Recientes es privado';
        const opens = m.op === 'focus' && m.k === 'ok' ? (f.startsWith('r:') ? f.slice(2) : f) : m.op === 'recent' ? String(m.key || '') : '';
        const src = opens.split(':')[0];
        if ((src === 'netflix' || src === 'web') && !P.web) return 'Abrir webs no está permitido';
        if (src === 'netflix' && guest) return 'Lo que se ve en Netflix es privado';
        if (src === 'spotify' && P.music === 'off') return 'La música no está permitida';
        // poner una lista o un álbum es elegir música: quien solo puede encolar (spotifyClamp) no lo cambia desde aquí
        if (src === 'spotify' && P.music === 'queue' && (m.op === 'recent' || f.startsWith('r:'))) return 'Solo puedes añadir canciones a la cola';
        return null;
      }, quiet: true, run: (m, ctx) => { // a quien no es admin, sin la ubicación de la casa ni sus horarios (como tv_idle del agente)
        const r = idle.run(m);
        return String(m.op || 'get') === 'get' && !(ctx && ctx.P && ctx.P.admin) ? idleForGuest(r) : r;
      } },
    ],
    routes: [{ path: '/idle/art', run(req, res, { url }) { // carátulas de Spotify servidas desde aquí, para poder sacar sus colores
      if (!isLocalTV(req)) return send(res, 403, 'solo desde la tele');
      return idle.art(req, res, url, send);
    } }],
  });
};

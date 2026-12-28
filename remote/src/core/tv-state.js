'use strict';
// @ts-check
// Estado de la tele que ven todos los mandos (título, dirección, volumen, vídeo, scroll, CDP) y su difusión:
// varios cambios seguidos se agrupan en un solo mensaje (30 ms). Con el reposo en pantalla lleva también su ambiente
// (`amb`: perfil y colores de la carátula), para que el mando tome el mismo color que la tele.
const { WebSocket } = require('ws');
const { accountPage, safeUrl } = require('../auth/redact');

const hostOf = u => { try { return new URL(u).host; } catch { return ''; } };

/**
 * @param {{ cdpUp: () => boolean, clients: () => Iterable<any>, ambient?: () => any, gateway?: () => any, unseen?: () => boolean, permsOf?: (c: any) => { admin?: boolean } }} o
 *   ambient: el del reposo (se crea después), o null si la tele no está en reposo
 *   gateway: estado de la conexión con el Fogar Gateway ({status, name}, sin clave ni dirección; se crea después)
 *   unseen: ¿hay avisos sin ver? Solo el booleano: el estado llega a todos los mandos, invitados incluidos, y los textos no
 *   permsOf: los permisos de un socket; a quien no es admin, la URL sin query ni `#` y, en una página de cuenta, sin título
 */
function createTvState({ cdpUp, clients, ambient = () => null, gateway = () => null, unseen = () => false, permsOf = () => ({ admin: false }) }) {
  // scroll: {pos, size} de 0 a 1, o null
  const state = { title: '', url: '', vol: /** @type {number | null} */ (null), muted: false, media: -1, scroll: /** @type {any} */ (null),
    tv: /** @type {{ power: 'on'|'off'|null, src: 'fogar'|'tv'|null } | null} */ (null) }; // tv: solo con TV_ADB (features/tele.js)
  function publicState() {
    return {
      t: 'state', title: state.title, url: state.url, host: hostOf(state.url),
      vol: state.vol, muted: state.muted, media: state.media, cdp: cdpUp(), scroll: state.scroll, amb: ambient(), tv: state.tv, gw: gateway(), unseen: !!unseen(),
    };
  }
  /** Lo que ve quien tiene estos permisos (lo mismo que tv_state del agente). @param {{ admin?: boolean } | null} P */
  function stateFor(P) {
    const s = publicState();
    return P && P.admin ? s : { ...s, url: safeUrl(s.url), ...(accountPage(s.url) && { title: null }) };
  }
  let bTimer = null;
  function broadcast() {
    if (bTimer) return;
    bTimer = setTimeout(() => {
      bTimer = null;
      const full = JSON.stringify(stateFor({ admin: true })), part = JSON.stringify(stateFor(null));
      for (const c of clients()) if (c.readyState === WebSocket.OPEN) c.send(permsOf(c).admin ? full : part);
    }, 30);
  }
  /** Chrome se fue: la página deja de saberse. */
  function clearPage() { state.title = ''; state.url = ''; state.media = -1; state.scroll = null; }
  return { state, publicState, stateFor, broadcast, clearPage, commands: [{ t: 'state', quiet: true, run: (m, ctx) => stateFor(ctx && ctx.P) }] };
}

module.exports = { createTvState, hostOf };

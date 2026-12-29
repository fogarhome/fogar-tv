'use strict';
// @ts-check
// Avisos sin ver: un aviso del agente que la tele no pudo enseñar (otra fuente, apagada, ADB ilegible) se guarda aquí
// hasta que alguien lo mira desde el mando. Solo { text, at, conversation }, los 5 últimos y 24 h, en el directorio de
// estado (0600, nunca en git). El texto solo sale por la orden `missed:list` (agente, y no a invitados): ni en el estado público,
// que ve cualquier mando, ni en el registro (solo cuentas).
// La orden `missed` junta con ellos los avisos guardados del gateway (`saved`, features/saved.js), que llevan `id` y se atienden
// de uno en uno: done (hecho) y snooze (10 minutos), con el aviso en `notice` (`id` es el número del mensaje del mando).

const MAX = 5, MAX_TEXT = 2000, TTL = 24 * 3600e3;

/**
 * @param {{ store: { load: () => any, save: (v: any) => void }, now?: () => number, onChange?: () => void, log?: { warn: (m: string) => void },
 *   saved?: () => Pick<ReturnType<typeof import('./saved')>, 'list' | 'seen' | 'snooze'> | null }} deps
 */
function createMissed({ store, now = Date.now, onChange = () => {}, log = { warn() {} }, saved = () => null }) {
  /** @typedef {{ text: string, at: number, conversation: string }} Item */
  /** @type {Item[] | null} */
  let items = null; // más nuevo primero; se lee una vez
  const load = () => items || (items = (() => {
    let r; try { r = store.load(); } catch { r = null; }
    if (!Array.isArray(r)) return [];
    const t = now();
    return r
      .filter(x => x && typeof x.text === 'string' && Number.isFinite(x.at) && x.at <= t + 60_000)
      .map(x => ({ text: x.text.slice(0, MAX_TEXT), at: x.at, conversation: typeof x.conversation === 'string' ? x.conversation : '' }))
      .sort((p, q) => q.at - p.at).slice(0, MAX);
  })());
  /** Guarda sin tirar al que llama: con el disco lleno o de solo lectura, la lista sigue en memoria. Solo se registra el código. */
  const persist = () => { try { store.save(items); } catch (e) { log.warn('avisos sin ver: no se pudo guardar (' + ((e && /** @type {any} */ (e).code) || 'error') + '), ' + (items ? items.length : 0) + ' en memoria'); } };
  /** Lo vigente (menos de 24 h). */
  const fresh = () => { const t = now(); return load().filter(x => t - x.at <= TTL); };

  function list() { return fresh().map(x => ({ text: x.text, at: x.at, conversation: x.conversation })); }
  function count() { return fresh().length; }
  function add(/** @type {{ text: string, conversation: string }} */ e) {
    items = [{ text: String(e.text ?? '').slice(0, MAX_TEXT), at: now(), conversation: String(e.conversation ?? '') }, ...fresh()].slice(0, MAX);
    persist();
    onChange();
  }
  function seen() { items = []; persist(); onChange(); }

  return {
    add, list, count, seen,
    /** @type {import('../transport/commands').Command[]} */
    commands: [
      // los avisos son de la casa: un invitado no los lee ni los da por vistos
      { t: 'missed', perm: (m, P, ctx) => (P.agent === 'off' ? 'El agente no está disponible para ti' : !P.admin && ctx && (ctx.asker || ctx.dev)?.role === 'guest' ? 'Los avisos son de la casa' : null),
        quiet: true, run: async m => {
        const s = saved(), FAIL = { error: 'No he podido avisar a Fogar. Prueba otra vez.' };
        if (m.op === 'seen') {                          // `ids`: los guardados que el mando enseñaba (uno que acaba de llegar no se da por visto)
          const ids = s ? s.list().map(x => x.id).filter(id => !Array.isArray(m.ids) || m.ids.includes(id)) : [];
          const ok = s ? await Promise.all(ids.map(id => s.seen(id))) : [];
          seen();
          return ok.every(Boolean) ? { ok: 1 } : FAIL;
        }
        if (m.op === 'list') return { items: [...list(), ...(s ? s.list() : [])].sort((p, q) => q.at - p.at) };
        if ((m.op === 'done' || m.op === 'snooze') && s && s.list().some(x => x.id === m.notice)) {
          return (await (m.op === 'done' ? s.seen(m.notice) : s.snooze(m.notice))) ? { ok: 1 } : FAIL;
        }
        if (m.op === 'done' || m.op === 'snooze') return { ok: 1 };   // ya lo atendió otro
        return { error: 'op desconocida' };
      } },
    ],
  };
}

module.exports = createMissed;

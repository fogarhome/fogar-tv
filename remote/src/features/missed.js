'use strict';
// @ts-check
// Avisos sin ver: un aviso del agente que la tele no pudo enseñar (otra fuente, apagada, ADB ilegible) se guarda aquí
// hasta que alguien lo mira desde el mando. Solo { text, at, conversation }, los 5 últimos y 24 h, en el directorio de
// estado (0600, nunca en git). El texto solo sale por la orden `missed:list` (permiso agent): ni en el estado público,
// que ve cualquier mando, ni en el registro (solo cuentas).

const MAX = 5, MAX_TEXT = 2000, TTL = 24 * 3600e3;

/**
 * @param {{ store: { load: () => any, save: (v: any) => void }, now?: () => number, onChange?: () => void, log?: { warn: (m: string) => void } }} deps
 */
function createMissed({ store, now = Date.now, onChange = () => {}, log = { warn() {} } }) {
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
      { t: 'missed', perm: 'agent', quiet: true, run: m => {
        if (m.op === 'seen') { seen(); return { ok: 1 }; }
        if (m.op === 'list') return { items: list() };
        return { error: 'op desconocida' };
      } },
    ],
  };
}

module.exports = createMissed;

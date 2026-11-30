'use strict';
// @ts-check
// Baja la música de Spotify mientras habla un aviso. Solo toca el volumen del stream de `spotifyd` en PipeWire (wpctl
// sobre el nodo del stream): ni el volumen de la tele (ADB) ni el del altavoz por defecto, que bajarían también la voz,
// que sale por el mismo HDMI. El stream solo existe mientras suena, así que `down` lo busca al llamarlo (pw-dump) y
// guarda su id y su volumen; `up` restaura ese id y, si el nodo ya no está (spotifyd se reinició o paró), no hace nada.
const { execFile } = require('node:child_process');

const FACTOR = 0.25;                    // «la cuarta parte»

/**
 * @param {{ runtimeDir?: string, run?: (cmd: string, args: string[]) => Promise<string>, log?: { warn: Function } }} o
 */
function createDuck({ runtimeDir, run, log = { warn() {} } }) {
  const env = { ...process.env, XDG_RUNTIME_DIR: runtimeDir || process.env.XDG_RUNTIME_DIR };
  const exec = run || ((/** @type {string} */ cmd, /** @type {string[]} */ args) => new Promise((res, rej) =>
    execFile(cmd, args, { env, timeout: 3000, maxBuffer: 16 * 1024 * 1024 }, (e, out) => e ? rej(e) : res(out))));
  /** @type {{ id: string, vol: number } | null} */
  let saved = null;

  /** Id del stream de reproducción de spotifyd, o null si no suena. */
  async function locate() {
    const nodes = JSON.parse(await exec('pw-dump', []));
    const n = nodes.find((/** @type {any} */ o) => {
      const p = o && o.info && o.info.props || {};
      return p['media.class'] === 'Stream/Output/Audio' && /spotifyd/i.test(`${p['application.name'] || ''} ${p['node.name'] || ''}`);
    });
    return n ? String(n.id) : null;
  }

  // down y up en serie: un up() que llega con un down() en curso espera a que este guarde el original, y dos down()
  // seguidos no leen el volumen ya bajado. Las dos funciones registran sus fallos y no lanzan, así que la cola no se rompe.
  let q = Promise.resolve();
  /** @param {() => Promise<void>} f */
  const seq = f => (q = q.then(f, f));

  return {
    down: () => seq(async () => {
      if (saved) return;                               // ya bajada: no pisar el original guardado
      try {
        const id = await locate();
        if (!id) return;
        const m = /Volume:\s*([\d.]+)/.exec(await exec('wpctl', ['get-volume', id]));
        if (!m) { log.warn(`duck: no se entiende el volumen de la música (wpctl get-volume ${id}): no se baja`); return; }
        const vol = parseFloat(m[1]);
        saved = { id, vol };
        await exec('wpctl', ['set-volume', id, (vol * FACTOR).toFixed(4)]);
      } catch (e) { log.warn('duck: no se pudo bajar la música', e instanceof Error ? e.message : String(e)); }
    }),
    up: () => seq(async () => {
      const s = saved; saved = null;
      if (!s) return;
      try { await exec('wpctl', ['set-volume', s.id, s.vol.toFixed(4)]); }
      catch (e) { log.warn('duck: no se pudo subir la música', e instanceof Error ? e.message : String(e)); }
    }),
  };
}

module.exports = { createDuck };

'use strict';
// @ts-check
// Las herramientas `tv_*` que la tele ofrece al agente por el Fogar Gateway (#480; docs del gateway: client-protocol.md §19).
// buildCatalog(): el cuerpo de PUT /tools/catalog (familia `tv`, esquemas JSON Schema 2020-12 sacados de zod, perfiles).
// dispatch(ev, post): atiende un `tool_call` en proceso (las mismas órdenes que el mando, con los permisos de un miembro de
// la casa, no los de admin del MCP: ver GATEWAY_DEV en src/auth/permissions.js; nunca por la API HTTP :8787) y contesta con post(call_id, {ok: true, result} | {ok: false, error: código}).
// Los argumentos y los resultados no van nunca al log: solo el nombre de la herramienta y códigos.
const { z } = require('zod/v4');
const { defineTools } = require('../tools/definitions');

const FAMILY = 'tv';
const CODE = /^[a-z_]{1,64}$/;                 // lo que el gateway acepta como código de error
const PROFILE_ID = /^[a-z0-9:_-]{1,64}$/;
const MAX_PROFILES = 32;

/** @param {any} d */
const slidesWithHtml = d => !!d && Array.isArray(d.slides) && d.slides.some((/** @type {any} */ s) => s && typeof s === 'object' && 'html' in s);
// Lo que el agente puede pedir por el gateway es más estrecho que por el MCP (que es del dueño): cada regla mira los
// argumentos ya validados y devuelve un código de error, o nada para seguir
/** @type {Record<string, (a: any) => string | undefined>} */
const RULES = {
  // las diapositivas con `html` lo meten tal cual en la página (innerHTML): por el gateway, solo texto e imágenes
  tv_present: a => (slidesWithHtml(a.data) ? 'invalid_args' : undefined),
  tv_update: a => (slidesWithHtml(a.data) ? 'invalid_args' : undefined),
};

/**
 * @param {{ io: { cmd: (m: any) => Promise<any>, state: () => Promise<any>, events: (since: number) => Promise<any> },
 *   profiles?: () => { id: string, label: string }[], log: { info: Function, warn: Function } }} o
 *   profiles: los perfiles personales de la tele (Netflix), `id` estable
 */
function createGatewayTools({ io, profiles = () => [], log }) {
  const defs = defineTools(z).map(d => ({ ...d, schema: z.object(d.shape) }));
  const byName = new Map(defs.map(d => [d.name, d]));
  // los esquemas no cambian: se sacan una vez (sin `$schema`: el gateway ya los lee como 2020-12)
  const tools = defs.map(d => {
    const input_schema = /** @type {any} */ (z.toJSONSchema(d.schema, { io: 'input' }));
    delete input_schema.$schema;
    return { name: d.name, description: d.description, input_schema, confirm: !!d.confirm, timeout_s: d.timeout_s || 20 };
  });

  function buildCatalog() {
    const ps = profiles().filter(p => PROFILE_ID.test(p.id) && typeof p.label === 'string' && p.label.length >= 1 && p.label.length <= 64);
    return { family: FAMILY, tools, profiles: ps.slice(0, MAX_PROFILES).map(p => ({ id: p.id, label: p.label })) };
  }

  /** Lo que devuelve una orden → la respuesta al gateway. Un error de la tele con forma de código va como error; uno escrito
   *  para la persona («No encuentro X en Netflix») va dentro del resultado, para que el agente pueda contarlo. @param {any} r */
  const answer = r => (r && typeof r.error === 'string' && CODE.test(r.error) ? { ok: false, error: r.error } : { ok: true, result: r ?? null });

  /** @param {import('./events').ToolCall} ev @param {(callId: string, result: any) => Promise<any>} post */
  async function dispatch(ev, post) {
    const d = byName.get(ev.tool);
    let res;
    if (!d) res = { ok: false, error: 'unknown_tool' };
    else if (d.confirm) res = { ok: false, error: 'not_allowed' };   // el gateway nunca las manda; si llegase una, tampoco aquí
    else {
      const p = d.schema.safeParse(ev.args ?? {});
      const no = p.success && RULES[d.name] ? RULES[d.name](p.data) : undefined;
      if (!p.success) res = { ok: false, error: 'invalid_args' };
      else if (no) res = { ok: false, error: no };
      else {
        // sin público (no debería pasar) cuenta como del hogar: lo personal da personal_data
        const audience = ev.audience && typeof ev.audience === 'object' ? ev.audience : { kind: 'household' };
        try { res = answer(await d.run(p.data, { ...io, audience })); }
        catch (e) {
          log.warn(`tools: ${d.name} falló (${e instanceof Error ? e.name : typeof e})`);   // ni el mensaje: puede llevar argumentos
          res = { ok: false, error: 'internal_error' };
        }
      }
    }
    try {
      const r = await post(ev.callId, res);
      const status = r && typeof r === 'object' ? r.status : r;
      if (typeof status === 'number' && (status < 200 || status >= 300)) log.warn(`tools: el gateway no recogió la respuesta de ${ev.tool} (HTTP ${status})`);
    } catch (e) { log.warn(`tools: no se pudo mandar la respuesta de ${ev.tool} (${e instanceof Error ? e.name : typeof e})`); }
  }

  return { buildCatalog, dispatch };
}

module.exports = { createGatewayTools };

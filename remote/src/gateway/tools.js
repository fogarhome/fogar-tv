'use strict';
// @ts-check
// Las herramientas `tv_*` que la tele ofrece al agente por el Fogar Gateway (#480; docs del gateway: client-protocol.md §19).
// buildCatalog(): el cuerpo de PUT /tools/catalog (familia `tv`, esquemas JSON Schema 2020-12 sacados de zod, perfiles).
// dispatch(ev, post): atiende un `tool_call` en proceso (las mismas órdenes que el mando, con los permisos de un miembro de
// la casa, no los de admin del MCP: ver GATEWAY_DEV en src/auth/permissions.js; nunca por la API HTTP :8787) y contesta con
// post(call_id, {ok: true, result} | {ok: false, error: código}).
// Errores: {ok: false, error} solo lleva códigos ([a-z_], los que el gateway acepta y el agente sabe tratar: not_allowed,
// personal_data, invalid_args…). Un error escrito para la persona («No encuentro X en Netflix», «Las presentaciones no
// están permitidas») va como {ok: true, result: {error}}: así el agente recibe el texto y se lo puede contar tal cual.
// Los argumentos y los resultados no van nunca al log: solo el nombre de la herramienta (el del catálogo) y códigos.
const net = require('node:net');
const { z } = require('zod/v4');
const { defineTools } = require('../tools/definitions');

const FAMILY = 'tv';
const CODE = /^[a-z_]{1,64}$/;                 // lo que el gateway acepta como código de error
const PROFILE_ID = /^[a-z0-9:_-]{1,64}$/;
const MAX_PROFILES = 32;

/** @param {any} d */
const slidesWithHtml = d => !!d && Array.isArray(d.slides) && d.slides.some((/** @type {any} */ s) => s && typeof s === 'object' && 'html' in s);

// la red de casa, la propia máquina y lo que no es una dirección pública (v4; las v4 dentro de una v6 ::ffff:x también cuentan)
const PRIVATE = new net.BlockList();
for (const [a, n] of /** @type {[string, number][]} */ ([['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]])) PRIVATE.addSubnet(a, n, 'ipv4');
for (const [a, n] of /** @type {[string, number][]} */ ([['::', 128], ['::1', 128], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]])) PRIVATE.addSubnet(a, n, 'ipv6');
const LOCAL_NAME = /(^|\.)(localhost|local|lan|internal|home\.arpa)$/;
/** El nombre (ya normalizado por URL) es de fuera de casa. @param {string} host */
function publicHost(host) {
  const ip = host.replace(/^\[|\]$/g, ''), v = net.isIP(ip);
  if (v) return !PRIVATE.check(ip, v === 6 ? 'ipv6' : 'ipv4');
  // shortcut: solo por el nombre; uno público que resuelva a una IP de casa (o una redirección) pasa. Mirar el DNS si hace falta
  return host.includes('.') && !LOCAL_NAME.test(host);
}

/**
 * @param {{ io: { cmd: (m: any) => Promise<any>, state: () => Promise<any>, events: (since: number) => Promise<any> },
 *   profiles?: () => { id: string, label: string }[], log: { info: Function, warn: Function },
 *   normUrl: (s: string) => string | null, self?: string[] }} o
 *   profiles: los perfiles personales de la tele (Netflix), `id` estable
 *   normUrl: lo que hará tv_open con el texto (control.normUrl); self: las direcciones de esta tele (SELF, la del mando)
 */
function createGatewayTools({ io, profiles = () => [], log, normUrl, self = [] }) {
  const selfHosts = new Set(self.map(u => { try { return new URL(u).hostname.replace(/\.$/, ''); } catch { return ''; } }).filter(Boolean));
  // Lo que el agente puede pedir por el gateway es más estrecho que por el MCP (que es del dueño): cada regla mira los
  // argumentos ya validados (y puede cambiarlos) y devuelve un código de error, o nada para seguir
  /** @type {Record<string, (a: any) => string | undefined>} */
  const RULES = {
    // solo webs públicas: ni la red de casa (router, NAS, Home Assistant) ni esta tele (su API, el mando)
    tv_open: a => {
      const u = normUrl(a.url);
      if (!u || !/^https?:\/\//i.test(u)) return 'invalid_args';
      let host;
      try { host = new URL(u).hostname.toLowerCase().replace(/\.$/, ''); } catch { return 'invalid_args'; }
      if (selfHosts.has(host) || !publicHost(host)) return 'not_allowed';
      a.url = u;   // se abre justo lo comprobado
    },
    // como a un invitado: el perfil es el de por defecto (o, en lo personal, el enlazado de quien pregunta); nunca lo elige el agente
    tv_netflix: a => { if (a.action === 'set_default_profile') return 'not_allowed'; delete a.profile; },
    // Spotify es una sola cuenta, la del titular: su biblioteca no es de quien pregunta (ni con audiencia persona)
    tv_spotify: a => (a.action === 'like' ? 'not_allowed'
      : ['recent', 'playlists'].includes(a.action) || (a.action === 'uri' && /^(liked$|spotify:collection|spotify:user:)/.test(a.uri || '')) ? 'personal_data' : undefined),
    // los ajustes de la tele (privacidad, horarios, registro de uso) son del admin; el agente solo la abre o los lee
    tv_idle: a => (a.op === 'set' ? 'not_allowed' : undefined),
    // las diapositivas con `html` lo meten tal cual en la página (innerHTML): por el gateway, solo texto e imágenes
    tv_present: a => (slidesWithHtml(a.data) ? 'invalid_args' : undefined),
    tv_update: a => (slidesWithHtml(a.data) ? 'invalid_args' : undefined),
  };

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

  // y lo que no sale de una respuesta que sí se da
  /** @type {Record<string, (a: any, r: any) => void>} */
  const TRIM = {
    tv_spotify: (a, r) => { if (a.action === 'now' && r && typeof r === 'object') delete r.liked; },   // su «me gusta», del titular
  };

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
        try {
          const r = await d.run(p.data, { ...io, audience });
          TRIM[d.name]?.(p.data, r);
          res = answer(r);
        }
        catch (e) {
          log.warn(`tools: ${d.name} falló (${e instanceof Error ? e.name : typeof e})`);   // ni el mensaje: puede llevar argumentos
          res = { ok: false, error: 'internal_error' };
        }
      }
    }
    const name = d ? d.name : '(desconocida)';   // nunca ev.tool: lo manda el gateway tal cual
    try {
      const r = await post(ev.callId, res);
      const status = r && typeof r === 'object' ? r.status : r;
      if (typeof status === 'number' && (status < 200 || status >= 300)) log.warn(`tools: el gateway no recogió la respuesta de ${name} (HTTP ${status})`);
    } catch (e) { log.warn(`tools: no se pudo mandar la respuesta de ${name} (${e instanceof Error ? e.name : typeof e})`); }
  }

  return { buildCatalog, dispatch };
}

module.exports = { createGatewayTools };

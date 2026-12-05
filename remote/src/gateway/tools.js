'use strict';
// @ts-check
// Las herramientas `tv_*` que la tele ofrece al agente por el Fogar Gateway (#480; docs del gateway: client-protocol.md §19).
// buildCatalog(): el cuerpo de PUT /tools/catalog (familia `tv`, esquemas JSON Schema 2020-12 sacados de zod, perfiles).
// dispatch(ev, post): atiende un `tool_call` en proceso (las mismas órdenes que el mando; nunca por la API HTTP :8787) con los
// permisos de quien habla: un miembro de la casa (GATEWAY_DEV) o, si el gateway dice que es un admin/owner en su conversación
// privada (`audience.role`, §19), admin. Contesta con post(call_id, {ok: true, result} | {ok: false, error: código}).
// Niveles (LEVEL): los mismos que el gateway (read < operate < sensitive < manage); el gateway decide primero (hoy el agente
// no pasa de operate) y la tele es la segunda barrera: sensitive y manage, solo para un admin.
// Errores: {ok: false, error} solo lleva códigos ([a-z_], los que el gateway acepta y el agente sabe tratar: not_allowed,
// personal_data, invalid_args…). Un error escrito para la persona («No encuentro X en Netflix», «Las presentaciones no
// están permitidas») va como {ok: true, result: {error}}: así el agente recibe el texto y se lo puede contar tal cual.
// Los argumentos y los resultados no van nunca al log: solo el nombre de la herramienta (el del catálogo) y códigos.
const net = require('node:net');
const dns = require('node:dns');
const { z } = require('zod/v4');
const { defineTools } = require('../tools/definitions');

const FAMILY = 'tv';
const CODE = /^[a-z_]{1,64}$/;                 // lo que el gateway acepta como código de error
const PROFILE_ID = /^[a-z0-9:_-]{1,64}$/;
const MAX_PROFILES = 32;

// el nivel que la tele declara de cada herramienta (`level` del catálogo). Igual o por encima del mínimo del gateway
// (TOOL_FLOORS de fogar-gateway, services/tools/catalog.py): el efectivo es el mayor de los dos. tv_activity va en operate
// aunque allí sea read: también pinta en la pantalla. Una que no esté aquí sale sensitive (falla cerrado)
/** @type {Record<string, 'read' | 'operate' | 'sensitive' | 'manage'>} */
const LEVEL = {
  tv_state: 'read', tv_events: 'read', tv_links: 'read',
  tv_screenshot: 'sensitive', tv_show_html: 'sensitive', tv_click_at: 'sensitive', tv_click_text: 'sensitive',
  tv_admin_link: 'manage',
  ...Object.fromEntries(['tv_activity', 'tv_channel', 'tv_close', 'tv_idle', 'tv_key', 'tv_media', 'tv_nav', 'tv_netflix', 'tv_open',
    'tv_open_app', 'tv_power', 'tv_present', 'tv_source', 'tv_spotify', 'tv_toast', 'tv_type', 'tv_update', 'tv_volume',
    'tv_youtube'].map(n => [n, 'operate'])),
};
const ADMIN_ONLY = new Set(['sensitive', 'manage']);

/** Quien habla es admin para la tele: un admin/owner en su conversación privada (el gateway ya acota el rol). @param {any} au */
const isAdmin = au => !!au && au.kind === 'person' && (au.role === 'owner' || au.role === 'admin');

// páginas de cuenta y correo: su texto (y su URL) es de la persona con la sesión abierta, no de quien pregunte en el salón.
// Navegar, buscar y reproducir en Netflix, Spotify o YouTube sigue igual; esto solo tapa leerlas (tv_links, tv_state)
// shortcut: lista corta de rutas conocidas; si aparece otra página de cuenta, se añade aquí
/** @param {string} u */
function accountPage(u) {
  let x;
  try { x = new URL(u); } catch { return false; }
  const h = x.hostname.toLowerCase(), p = x.pathname.toLowerCase();
  if (/^(accounts|myaccount|mail|contacts|payments|pay|drive|docs|calendar|photos|keep)\.google\.com$/.test(h) || h === 'accounts.spotify.com') return true;
  if (/(^|\.)youtube\.com$/.test(h)) return /^\/(account|feed\/(history|library|subscriptions|you)|playlist)(\/|$)/.test(p);
  if (/(^|\.)spotify\.com$/.test(h)) return /^\/([a-z]{2}(-[a-z]{2})?\/)?account(\/|$)/.test(p);
  if (/(^|\.)netflix\.com$/.test(h)) return /^\/([a-z]{2}(-[a-z]{2})?\/)?(account|youraccount|billingactivity|password|settings)(\/|$)/.test(p);
  return false;
}
/** La URL sin query ni `#` (pueden llevar tokens); en una página de cuenta, solo el origen. @param {any} u */
function safeUrl(u) {
  if (typeof u !== 'string' || !u) return u;
  try {
    const x = new URL(u);
    if (x.protocol === 'about:') return u;
    if (!/^https?:$/.test(x.protocol)) return x.protocol;   // data:, blob:, chrome:… pueden llevar contenido: solo el esquema
    return accountPage(u) ? x.origin + '/' : x.origin + x.pathname;
  } catch { return null; }
}
// tv_idle get para quien no es admin: nada de dónde está la casa ni de los horarios de quien vive en ella
const IDLE_CFG = ['mode', 'idleMin', 'music', 'calm', 'layout', 'glass'];

/** @param {any} d */
const slidesWithHtml = d => !!d && Array.isArray(d.slides) && d.slides.some((/** @type {any} */ s) => s && typeof s === 'object' && 'html' in s);

// la red de casa, la propia máquina y lo que no es una dirección pública (v4; las v4 dentro de una v6 ::ffff:x también cuentan)
const PRIVATE = new net.BlockList();
for (const [a, n] of /** @type {[string, number][]} */ ([['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]])) PRIVATE.addSubnet(a, n, 'ipv4');
for (const [a, n] of /** @type {[string, number][]} */ ([['::', 128], ['::1', 128], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2002::', 16]])) PRIVATE.addSubnet(a, n, 'ipv6');
const LOCAL_NAME = /(^|\.)(localhost|local|lan|internal|home\.arpa)$/;
/** El nombre (ya normalizado por URL) es de fuera de casa. @param {string} host */
function publicHost(host) {
  const ip = host.replace(/^\[|\]$/g, ''), v = net.isIP(ip);
  if (v) return !PRIVATE.check(ip, v === 6 ? 'ipv6' : 'ipv4');
  // solo por el nombre: el DNS lo mira tv_open aparte
  return host.includes('.') && !LOCAL_NAME.test(host);
}

/** @param {string} host @returns {Promise<{ address: string, family: number }[]>} */
const lookupAll = host => dns.promises.lookup(host, { all: true, verbatim: true });

/**
 * @param {{ io: { cmd: (m: any, who?: { admin: boolean }) => Promise<any>, state: () => Promise<any>, events: (since: number) => Promise<any> },
 *   profiles?: () => { id: string, label: string }[], log: { info: Function, warn: Function },
 *   normUrl: (s: string) => string | null, self?: string[], lookup?: typeof lookupAll }} o
 *   io.cmd(m, who): la orden, con los permisos de admin si who.admin
 *   profiles: los perfiles personales de la tele (Netflix), `id` estable
 *   normUrl: lo que hará tv_open con el texto (control.normUrl); self: las direcciones de esta tele (SELF, la del mando)
 *   lookup: el DNS (las pruebas lo cambian)
 */
function createGatewayTools({ io, profiles = () => [], log, normUrl, self = [], lookup = lookupAll }) {
  const selfHosts = new Set(self.map(u => { try { return new URL(u).hostname.replace(/\.$/, ''); } catch { return ''; } }).filter(Boolean));
  // Lo que el agente puede pedir por el gateway es más estrecho que por el MCP (que es del dueño): cada regla mira los
  // argumentos ya validados (y puede cambiarlos) y devuelve un código de error, o nada para seguir. `admin`: habla un admin
  /** @type {Record<string, (a: any, admin: boolean) => string | undefined | Promise<string | undefined>>} */
  const RULES = {
    // solo webs públicas: ni la red de casa (router, NAS, Home Assistant) ni esta tele (su API, el mando), tampoco con un
    // nombre público que resuelva a una IP de casa (tipo 192-168-1-1.nip.io): se mira el DNS y vale si todas son públicas
    // shortcut: Chrome vuelve a resolver al abrir (un DNS que cambie entre medias, o una redirección, pasa); cubre lo fácil
    tv_open: async a => {
      const u = normUrl(a.url);
      if (!u || !/^https?:\/\//i.test(u)) return 'invalid_args';
      let host;
      try { host = new URL(u).hostname.toLowerCase().replace(/\.$/, ''); } catch { return 'invalid_args'; }
      if (selfHosts.has(host) || !publicHost(host)) return 'not_allowed';
      if (!net.isIP(host.replace(/^\[|\]$/g, ''))) {
        let addrs;
        try { addrs = await lookup(host); } catch { return 'host_not_found'; }
        if (!addrs.length) return 'host_not_found';
        if (addrs.some(x => !publicHost(x.family === 6 ? `[${x.address}]` : x.address))) return 'not_allowed';
      }
      a.url = u;   // se abre justo lo comprobado
    },
    // leer el texto de una página de cuenta o de correo: solo un admin en su privada
    tv_links: async (a, admin) => (!admin && accountPage((await io.state())?.url || '') ? 'personal_data' : undefined),
    // como a un invitado: el perfil es el de por defecto (o, en lo personal, el enlazado de quien pregunta); nunca lo elige el agente
    tv_netflix: a => { if (a.action === 'set_default_profile') return 'not_allowed'; delete a.profile; },
    // Spotify es una sola cuenta, la del titular: su biblioteca no es de quien pregunta (ni con audiencia persona)
    tv_spotify: a => (a.action === 'like' ? 'not_allowed'
      : ['recent', 'playlists'].includes(a.action) || (a.action === 'uri' && /^(liked$|spotify:collection|spotify:user:)/.test(a.uri || '')) ? 'personal_data' : undefined),
    // los ajustes de la tele (privacidad, horarios, registro de uso) son del admin: el agente los cambia solo si habla uno
    tv_idle: (a, admin) => (a.op === 'set' && !admin ? 'not_allowed' : undefined),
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
    return { name: d.name, description: d.description, input_schema, confirm: false, timeout_s: d.timeout_s || 20, level: LEVEL[d.name] || 'sensitive' };
  });

  function buildCatalog() {
    const ps = profiles().filter(p => PROFILE_ID.test(p.id) && typeof p.label === 'string' && p.label.length >= 1 && p.label.length <= 64);
    return { family: FAMILY, tools, profiles: ps.slice(0, MAX_PROFILES).map(p => ({ id: p.id, label: p.label })) };
  }

  /** Lo que devuelve una orden → la respuesta al gateway. Un error de la tele con forma de código va como error; uno escrito
   *  para la persona («No encuentro X en Netflix») va dentro del resultado, para que el agente pueda contarlo. @param {any} r */
  const answer = r => (r && typeof r.error === 'string' && CODE.test(r.error) ? { ok: false, error: r.error } : { ok: true, result: r ?? null });

  // y lo que no sale de una respuesta que sí se da (puede devolver otra)
  /** @type {Record<string, (a: any, r: any, admin: boolean) => any>} */
  const TRIM = {
    // los enlaces, sin query ni `#` (tokens); y si mientras se leían la página pasó a ser de cuenta, nada
    tv_links: async (a, r, admin) => {
      if (admin || !r || typeof r !== 'object' || !Array.isArray(r.items)) return r;
      if (accountPage((await io.state())?.url || '')) return { error: 'personal_data' };
      return { ...r, items: r.items.map((/** @type {any} */ it) => (it && typeof it.href === 'string' ? { ...it, href: safeUrl(it.href) } : it)) };
    },
    tv_spotify: (a, r) => { if (a.action === 'now' && r && typeof r === 'object') delete r.liked; return r; },   // su «me gusta», del titular
    // la URL, sin query ni `#`; en una página de cuenta, ni la ruta ni el título (Gmail lleva ahí el correo)
    tv_state: (a, r, admin) => {
      if (admin || !r || typeof r !== 'object' || typeof r.url !== 'string') return r;
      return { ...r, url: safeUrl(r.url), ...(accountPage(r.url) && { title: null }) };
    },
    tv_idle: (a, r, admin) => {
      if (admin || a.op !== 'get' || !r || typeof r !== 'object' || r.error) return r;
      const c = r.cfg && typeof r.cfg === 'object' ? r.cfg : {};
      const cfg = Object.fromEntries(IDLE_CFG.filter(k => k in c).map(k => [k, c[k]]));
      return { cfg: { ...cfg, privacy: { on: !!(c.privacy && c.privacy.on) } }, profile: r.profile, weather: r.weather ?? null, idle: r.idle,
        idleInMin: r.idleInMin ?? null };
    },
  };

  /** @param {import('./events').ToolCall} ev @param {(callId: string, result: any) => Promise<any>} post */
  async function dispatch(ev, post) {
    const d = byName.get(ev.tool);
    let res;
    // sin público (no debería pasar) cuenta como del hogar: lo personal da personal_data
    const audience = ev.audience && typeof ev.audience === 'object' ? ev.audience : { kind: 'household' };
    const admin = isAdmin(audience);
    if (!d) res = { ok: false, error: 'unknown_tool' };
    // segunda barrera: el gateway no debería mandarlas a quien no es admin (y hoy no se las da al agente); si llega, aquí tampoco
    else if (ADMIN_ONLY.has(LEVEL[d.name] || 'sensitive') && !admin) res = { ok: false, error: 'not_allowed' };
    else {
      try {
        const p = d.schema.safeParse(ev.args ?? {});
        const no = p.success && RULES[d.name] ? await RULES[d.name](p.data, admin) : undefined;
        if (!p.success) res = { ok: false, error: 'invalid_args' };
        else if (no) res = { ok: false, error: no };
        else {
          const r = await d.run(p.data, { ...io, cmd: m => io.cmd(m, { admin }), audience });
          res = answer(TRIM[d.name] ? await TRIM[d.name](p.data, r, admin) : r);
        }
      }
      catch (e) {
        log.warn(`tools: ${d.name} falló (${e instanceof Error ? e.name : typeof e})`);   // ni el mensaje: puede llevar argumentos
        res = { ok: false, error: 'internal_error' };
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

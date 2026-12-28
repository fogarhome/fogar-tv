'use strict';
// @ts-check
// Lo que quien no es admin no debe ver ni abrir, en un solo sitio para todos los caminos (agente por el gateway, mando, API):
// páginas de cuenta, URLs con tokens, ajustes del reposo con la casa dentro y direcciones que no son webs públicas.
const net = require('node:net');
const dns = require('node:dns');
const os = require('node:os');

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
/** La respuesta de idle get recortada a lo de presentación. @param {any} r */
function idleForGuest(r) {
  if (!r || typeof r !== 'object' || r.error) return r;
  const c = r.cfg && typeof r.cfg === 'object' ? r.cfg : {};
  const cfg = Object.fromEntries(IDLE_CFG.filter(k => k in c).map(k => [k, c[k]]));
  return { cfg: { ...cfg, privacy: { on: !!(c.privacy && c.privacy.on) } }, profile: r.profile, weather: r.weather ?? null, idle: r.idle,
    idleInMin: r.idleInMin ?? null };
}

// la red de casa, la propia máquina y lo que no es una dirección pública (v4; las v4 dentro de una v6 ::ffff:x también cuentan)
const PRIVATE = new net.BlockList();
for (const [a, n] of /** @type {[string, number][]} */ ([['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]])) PRIVATE.addSubnet(a, n, 'ipv4');
for (const [a, n] of /** @type {[string, number][]} */ ([['::', 128], ['::1', 128], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2002::', 16]])) PRIVATE.addSubnet(a, n, 'ipv6');
// y las direcciones de este equipo que sí son públicas (una v6 global, con su /64: la red de casa)
for (const a of Object.values(os.networkInterfaces()).flat()) {
  if (!a || a.internal) continue;
  if (a.family === 'IPv6' && !PRIVATE.check(a.address, 'ipv6')) PRIVATE.addSubnet(a.address, 64, 'ipv6');
  else if (a.family === 'IPv4' && !PRIVATE.check(a.address, 'ipv4')) PRIVATE.addAddress(a.address, 'ipv4');
}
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
 * La URL (http/https ya normalizada) es una web pública: ni esta tele (`selfHosts`) ni la red de casa, tampoco con un nombre
 * público que resuelva a una IP de casa (tipo 192-168-1-1.nip.io): se mira el DNS y vale si todas son públicas.
 * Devuelve el código de error (not_allowed, host_not_found, invalid_args) o undefined.
 * shortcut: Chrome vuelve a resolver al abrir (un DNS que cambie entre medias, o una redirección, pasa); cubre lo fácil
 * @param {string} u @param {{ selfHosts?: Set<string>, lookup?: typeof lookupAll }} [o]
 */
async function publicUrlError(u, { selfHosts = new Set(), lookup = lookupAll } = {}) {
  let host;
  try { const x = new URL(u); if (!/^https?:$/.test(x.protocol)) return 'invalid_args'; host = x.hostname.toLowerCase().replace(/\.$/, ''); } catch { return 'invalid_args'; }
  if (selfHosts.has(host) || !publicHost(host)) return 'not_allowed';
  if (!net.isIP(host.replace(/^\[|\]$/g, ''))) {
    let addrs;
    try { addrs = await lookup(host); } catch { return 'host_not_found'; }
    if (!addrs.length) return 'host_not_found';
    if (addrs.some(x => !publicHost(x.family === 6 ? `[${x.address}]` : x.address))) return 'not_allowed';
  }
  return undefined;
}

module.exports = { accountPage, safeUrl, IDLE_CFG, idleForGuest, publicHost, publicUrlError, lookupAll };

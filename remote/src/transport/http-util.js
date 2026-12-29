'use strict';
// @ts-check
// Piezas pequeñas de HTTP que comparten las rutas: responder, leer un cuerpo JSON con tope, la cookie del dispositivo,
// la IP real tras el proxy local y saber si quien pide es el navegador de la propia tele.

const net = require('node:net');
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
};

/** Cabeceras de seguridad en todas las respuestas. */
function send(res, code, body, headers = {}) {
  res.writeHead(code, { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ...headers });
  res.end(body);
}
const json = (res, code, obj, h = {}) => send(res, code, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...h });

/**
 * Lee el cuerpo entero sin pasar de `max` bytes. Devuelve el texto, o null si es demasiado grande.
 * @returns {Promise<string | null>}
 */
async function readBody(req, max) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > max) return null; chunks.push(c); }
  return Buffer.concat(chunks).toString();
}

// cookie con el token del dispositivo: si el navegador pierde su almacenamiento, sigue entrando sin volver a emparejar
const cookieTok = req => (/(?:^|;\s*)tvt=([a-f0-9]{32})/.exec(req.headers.cookie || '') || [])[1] || '';
const setCookie = (t, exp) => ({ 'Set-Cookie': `tvt=${t}; Path=/; Max-Age=${exp ? Math.max(60, Math.round((exp - Date.now()) / 1000)) : 400 * 86400}; HttpOnly; SameSite=Lax` });
/** Token de la petición: cabecera Bearer, ?t= o cookie. */
const reqToken = (req, url) => (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || url.searchParams.get('t') || cookieTok(req);

// IP real del cliente cuando llega a través de un proxy local (nginx, tailscale serve): la última de X-Forwarded-For que no
// es de este equipo, la que pone el proxy (nginx la reescribe; un proxy que añade deja delante lo que mandó el cliente, y
// dos proxies encadenados dejan detrás 127.0.0.1)
// Una IPv6 cuenta por su /64 (un equipo cambia de dirección dentro de su red cuando quiere): para el freno y los huecos
function clientIp(req) {
  const a = (req.socket.remoteAddress || '').replace('::ffff:', '');
  if ((a === '127.0.0.1' || a === '::1') && req.headers['x-forwarded-for']) {
    const l = String(req.headers['x-forwarded-for']).split(',').map(x => x.trim().slice(0, 64)).filter(Boolean);
    return net64(l.filter(x => !/^(127\.|::1$|::ffff:127\.)/.test(x)).pop() || l.pop() || a);
  }
  return net64(a);
}
/** @param {string} a */
function net64(a) {
  a = a.replace(/^\[|\]$/g, '').replace(/%.*$/, '').replace(/^::ffff:(?=\d+\.)/i, '');
  if (net.isIP(a) !== 6 || a === '::1' || a.includes('.')) return a;
  const [h, t] = a.split('::'), hs = h ? h.split(':') : [], ts = t === undefined ? [] : t ? t.split(':') : [];
  const full = t === undefined ? hs : [...hs, ...Array(8 - hs.length - ts.length).fill('0'), ...ts];
  return full.slice(0, 4).map(x => parseInt(x, 16).toString(16)).join(':') + '::/64';
}
// solo el navegador de la propia tele (bucle local, sin pasar por el proxy de Tailscale) y pidiendo por la dirección local:
// un proxy que reenviara sin cabeceras trae el nombre público en Host
const LOOP_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
function isLocalTV(req) {
  const a = req.socket.remoteAddress || '';
  const loop = a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
  return loop && LOOP_HOST.test(String(req.headers.host || '')) && !req.headers['x-forwarded-for'] && !req.headers['x-forwarded-host'] && !req.headers['tailscale-user-login'];
}
// la petición la hace una página del propio mando (o algo que no es un navegador, sin Origin): no otra web ni otro puerto
function sameOrigin(req) {
  const o = req.headers.origin;
  if (!o) return true;
  try { return new URL(o).host.toLowerCase() === String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase(); } catch { return false; }
}

// el nombre por el que se pide es de casa: una IP, un nombre sin dominio, .local/.lan/.home/.internal/.home.arpa/.localhost,
// la tailnet (.ts.net) o uno de `extra` (la dirección pública configurada). Un nombre de internet que apunta a una IP de
// casa (DNS que cambia de IP a mitad) no llega al mando
const HOME_NAME = /(^|\.)(local|lan|home|internal|home\.arpa|localhost|ts\.net)$/;
/** @param {any} req @param {Set<string>} [extra] */
function homeHost(req, extra = new Set()) {
  const raw = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
  if (!raw) return true;
  let h; try { h = new URL('http://' + raw).hostname; } catch { return false; }
  h = h.replace(/\.$/, '');
  return !!net.isIP(h.replace(/^\[|\]$/g, '')) || !h.includes('.') || HOME_NAME.test(h) || extra.has(h);
}

module.exports = { TYPES, send, json, readBody, cookieTok, setCookie, reqToken, clientIp, isLocalTV, sameOrigin, homeHost };

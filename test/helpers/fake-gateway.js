'use strict';
// Fogar Gateway falso (protocolo 5) para pruebas y capturas: GET /.well-known/fogar-gateway, POST /pair (código `code`, devuelve un `token`
// que empieza por `keyPrefix`) y el WebSocket /ws/stream (el primer mensaje exige `protocol: 5` y `token`: si falta o
// difiere, 4003; si el token no empieza por `keyPrefix`, 4010 como el de verdad). Lo que llega a /pair queda en `pairs`
// y cada primer mensaje del WebSocket en `hands`. GET /events?audio=1 (SSE): exige `Authorization: Bearer <token que empiece por
// keyPrefix>` (si no, 401), manda `retry: 1000` y `ready`, y deja abierto el stream; `pushEvent(obj, id?)` escribe un evento en
// todos los streams abiertos (con `id` si se da; los `audio` no lo llevan) y `closeEvents()` los cierra (fin normal). Cada
// petición queda en `eventReqs` ({ url, headers }). Temporizadores y avisos guardados (§21): `automations` y `notices` son lo que
// devuelven GET /automations y /notices; los POST quedan en `noticeCalls` ({ id, what, body }) y `speech` es la voz (null: 503).
const http = require('node:http');
const path = require('node:path');
const { WebSocketServer } = require(path.join(__dirname, '..', '..', 'remote', 'node_modules', 'ws'));

/** @param {{ name?: string, code?: string, keyPrefix?: string }} [o] */
async function startFakeGateway({ name = 'green-house', code = '123456', keyPrefix = 'e2e-gw-key' } = {}) {
  const pairs = [];
  const hands = [];
  const eventReqs = [];
  const catalogs = [], toolResults = [];   // PUT /tools/catalog y POST /tools/calls/{id} (#480)
  const automations = [], notices = [], noticeCalls = [], voice = { /** @type {Buffer | null} */ speech: null };
  /** @type {Set<import('node:http').ServerResponse>} */ const streams = new Set();
  let n = 0;
  const srv = http.createServer((req, res) => {
    if (req.method === 'GET' && (req.url || '').startsWith('/events')) {
      eventReqs.push({ url: req.url, headers: req.headers });
      const m = /^Bearer (.+)$/.exec(String(req.headers.authorization || ''));
      if (!m || !m[1].startsWith(keyPrefix)) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"detail":"invalid or inactive credential"}'); }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write('retry: 1000\n\n');
      res.write(`data: ${JSON.stringify({ type: 'ready' })}\n\n`);
      streams.add(res);
      res.on('close', () => streams.delete(res));
      return;
    }
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      const send = (s, j) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
      if (req.method === 'PUT' && req.url === '/tools/catalog') { catalogs.push(JSON.parse(body)); return send(200, { warnings: [] }); }
      const call = /^\/tools\/calls\/([\w-]+)$/.exec(req.url || '');
      if (req.method === 'POST' && call) { toolResults.push({ callId: call[1], body: JSON.parse(body) }); res.writeHead(204); return res.end(); }
      if (req.method === 'GET' && req.url === '/.well-known/fogar-gateway') return send(200, { service: 'fogar-gateway', version: '5.1.0', name, instance_id: 'test' });
      if (req.method === 'POST' && req.url === '/pair') {
        let j = {}; try { j = JSON.parse(body); } catch {}
        pairs.push(j);
        if (j.code !== code) return send(400, { detail: 'invalid or expired code' });
        return send(201, { client_id: 'c' + (++n), name: j.name, token: `${keyPrefix}-${n}`, scopes: j.scopes || [], gateway: { name, version: '5.1.0' } });
      }
      if (req.method === 'GET' && req.url === '/automations') return send(200, { now: new Date().toISOString(), timezone: 'Europe/Madrid', automations });
      if (req.method === 'GET' && req.url === '/notices') return send(200, { now: new Date().toISOString(), notices });
      const nt = /^\/notices\/([\w-]+)\/(speech|seen|snooze)$/.exec(req.url || '');
      if (req.method === 'POST' && nt) {
        noticeCalls.push({ id: nt[1], what: nt[2], body: body ? JSON.parse(body) : null });
        if (nt[2] !== 'speech') return send(200, {});
        if (!voice.speech) return send(503, { detail: 'tts_unavailable' });
        res.writeHead(200, { 'content-type': 'audio/pcm' }); return res.end(voice.speech);
      }
      send(404, {});
    });
  });
  const wss = new WebSocketServer({ server: srv, path: '/ws/stream' });
  wss.on('connection', ws => ws.once('message', d => {
    let h = {}; try { h = JSON.parse(d.toString()); } catch {}
    hands.push(h);
    if (h.protocol !== 5 || typeof h.token !== 'string') return ws.close(4003, 'unsupported protocol');
    if (!h.token.startsWith(keyPrefix)) return ws.close(4010, 'invalid or inactive credential');
    ws.send(JSON.stringify({ type: 'ready', session_id: 's', agent: h.agent || 'main' }));
  }));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = /** @type {any} */ (srv.address()).port;
  return {
    eventReqs, catalogs, toolResults, automations, notices, noticeCalls, voice,
    pushEvent: (ev, id) => { for (const r of streams) r.write(`${id != null ? `id: ${id}\n` : ''}data: ${JSON.stringify(ev)}\n\n`); },
    closeEvents: () => { for (const r of [...streams]) r.end(); },
    port, host: `127.0.0.1:${port}`, url: `ws://127.0.0.1:${port}/ws/stream`, pairs, hands, key: `${keyPrefix}-0`,
    stop: () => { for (const c of wss.clients) c.terminate(); for (const r of streams) r.destroy(); return new Promise(r => srv.close(r)); },
  };
}

module.exports = { startFakeGateway };

#!/usr/bin/env node
'use strict';
// MCP "tv-canvas": controla el navegador de la pantalla (Chrome en modo kiosco) a través de la API del mando.
//   TV_URL        base de la API (por defecto http://127.0.0.1:8787; /api/* solo responde desde el propio servidor)
//   TV_TOKEN      token del mando (si no se indica, se lee de TV_TOKEN_FILE o TV_STATE_DIR/token)
//   TV_STATE_DIR  carpeta de estado del servidor (por defecto ~/.local/state/fogar-tv), como en el servidor
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');
// las herramientas (también las ofrece la tele al gateway); la copia del plugin lleva las suyas al lado (scripts/sync-plugin.sh)
const { defineTools } = require(fs.existsSync(path.join(__dirname, 'definitions.js')) ? './definitions.js' : '../remote/src/tools/definitions.js');

const BASE = (process.env.TV_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
function token() {
  if (process.env.TV_TOKEN) return process.env.TV_TOKEN.trim();
  const dir = process.env.TV_STATE_DIR || path.join(os.homedir(), '.local', 'state', 'fogar-tv');
  const f = process.env.TV_TOKEN_FILE || path.join(dir, 'token');
  try { return fs.readFileSync(f, 'utf8').trim(); } catch { return ''; }
}

async function api(method, p, body) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 150_000);
  try {
    const r = await fetch(BASE + p, {
      method, signal: ctl.signal,
      headers: { Authorization: 'Bearer ' + token(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let j; try { j = JSON.parse(text); } catch { j = { error: text.slice(0, 200) }; }
    if (!r.ok && !j.error) j.error = 'HTTP ' + r.status;
    return j;
  } catch (e) {
    return { error: 'no se pudo contactar con la tele (' + (e.name === 'AbortError' ? 'tiempo agotado' : e.message) + ')' };
  } finally { clearTimeout(timer); }
}
const cmd = m => api('POST', '/api/cmd', m);
const out = (j, ok) => ({
  content: [{ type: 'text', text: j.error ? 'Error: ' + j.error : (ok || JSON.stringify(j)) }],
  ...(j.error ? { isError: true } : {}),
});

const server = new McpServer({ name: 'tv-canvas', version: '0.1.0' });
const io = { cmd, state: () => api('GET', '/api/state'), events: since => api('GET', '/api/events?since=' + since) };
for (const d of defineTools(z)) {
  server.registerTool(d.name, { description: d.description, inputSchema: d.shape }, async a => {
    const j = await d.run(a, io);
    if (d.image && !j.error) return { content: [{ type: 'image', data: j.data, mimeType: j.mime }] };
    return out(j, d.text && !j.error ? d.text(j, a) : undefined);
  });
}

server.connect(new StdioServerTransport()).catch(e => { console.error(e); process.exit(1); });

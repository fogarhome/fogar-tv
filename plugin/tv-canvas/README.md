# tv-canvas

Plugin para controlar la pantalla de fogar-tv (Chrome en modo kiosco) desde Claude Code / Claude Desktop.

- `mcp/server.js`: servidor MCP (stdio) con 26 herramientas `tv_*`. Habla con la API del mando (`/api/cmd`).
  Es copia de `mcp/server.js` de la raíz del repo (`scripts/sync-plugin.sh`).
- `skills/tv-canvas`: cuándo y cómo usarlas.

## Configuración

`.mcp.json` toma dos variables del entorno en el que arranca Claude Code (expansión `${VAR:-por defecto}`):

| Variable | Por defecto | Qué es |
|---|---|---|
| `TV_URL` | `http://127.0.0.1:8787` | URL de la API del mando. Solo funciona en el propio servidor: `/api/*` responde 403 a lo que no llega de este equipo (también por un proxy) |
| `TV_TOKEN` | (vacío) | Token del mando. Vacío: se lee del fichero `TV_TOKEN_FILE` o `$TV_STATE_DIR/token` (por defecto `~/.local/state/fogar-tv/token`), que solo existe en el servidor |

## Instalación en el propio servidor
1. `cd mcp && npm install`
2. Instala el plugin desde esta carpeta. No hace falta exportar nada: usa `http://127.0.0.1:8787` y el fichero de token
   (si el servidor usa otro `TV_STATE_DIR`, exporta el mismo valor). Así lo usa OpenClaw.

## Desde otra máquina
Ya no: `/api/*` solo acepta peticiones del propio servidor. Desde fuera, la tele se maneja por el mando o por el Fogar
Gateway (plugin `fogar` de OpenClaw, herramientas `tv_*`), al que se conecta la propia tele. Este plugin se retirará.

'use strict';
// Mando web para la tele: raíz de composición. Aquí solo se crean las piezas, se conectan entre sí y se arrancan.
// HTTP + WebSocket  ->  Chrome (CDP: teclas, texto, navegación)  +  puntero X real (pointer.py)  +  volumen (wpctl)
// Escucha solo en loopback, red privada y Tailscale. Todo requiere token (fichero token en TV_STATE_DIR).
//
//   src/core/       configuración, carpeta de estado, registro con redacción, almacén JSON, estado de la tele
//   src/auth/       token maestro, dispositivos, roles, emparejar, permisos y freno de intentos
//   src/tv/         adaptadores de la tele: Chrome (CDP), puntero, volumen, sondeo de la página, tokens de la isla
//   src/features/   capacidades, cada una con sus órdenes (y rutas, si las tiene)
//   src/transport/  registro de órdenes, HTTP (rutas y estáticos), WebSocket, sesiones de los mandos

const path = require('node:path');
const { loadConfig } = require('./src/core/config');
const { prepareStateDir } = require('./src/core/state-dir');
const { createLog } = require('./src/core/log');
const { createTvState } = require('./src/core/tv-state');
const { createRateLimiter } = require('./src/auth/ratelimit');
const { createAccess } = require('./src/auth/access');
const createAccessCommands = require('./src/auth/commands');
const { GATEWAY_DEV, GATEWAY_ADMIN_DEV, permMeet } = require('./src/auth/permissions');
const createPairRoutes = require('./src/auth/pair-http');
const { publicHost, publicUrlError } = require('./src/auth/redact');
const { createCdp } = require('./src/tv/cdp');
const { createPointer, createAudio, createPairScreen } = require('./src/tv/devices');
const { readTokens } = require('./src/tv/tokens');
const { createPagePoll } = require('./src/tv/page-poll');
const { createAndroidTv } = require('./src/tv/android-tv');
const { createGatewayLink } = require('./src/gateway/link');
const { createGatewayStore } = require('./src/gateway/store');
const { createGatewayFeature } = require('./src/features/gateway');
const { createGatewayTools } = require('./src/gateway/tools');
const { createAutoPair } = require('./src/gateway/autopair');
const createTalk = require('./src/features/talk');
const { createSpeaker } = require('./src/tv/speaker');
const { createDuck } = require('./src/tv/duck');
const { createTalkView } = require('./src/tv/talk-view');
const { FORM_BINDING } = require('./src/tv/agent-contract');
const { stageOf } = require('./src/tv/agent-form');
const createStage = require('./src/features/stage');
const createKeyboard = require('./src/features/keyboard');
const createControl = require('./src/features/control');
const createSpotify = require('./src/features/spotify');
const createIdle = require('./src/features/idle');
const createUsage = require('./src/features/usage');
const createMissed = require('./src/features/missed');
const createNotices = require('./src/features/notices');
const createSaved = require('./src/features/saved');
const createNetflix = require('./src/features/netflix');
const { createWatch, intentOf } = require('./src/features/netflix-watch');
const createYoutube = require('./src/features/youtube');
const createTele = require('./src/features/tele');
const { createJsonStore } = require('./src/core/json-store');
const { createCommands } = require('./src/transport/commands');
const { createSessions } = require('./src/transport/sessions');
const { createWs } = require('./src/transport/ws');
const { createHttp } = require('./src/transport/http');
const { createStatic, manifestRoute } = require('./src/transport/static');
const createApiRoutes = require('./src/transport/api');
const { listen } = require('./src/transport/listen');
const { shutdown } = require('./src/core/shutdown');

const CFG = loadConfig();
const { ROOT, PUB, PORT, CDP_PORT, DEBUG, NO_POINTER, SELF } = CFG;

// ───────────────────────── base: registro, conexiones de los mandos y estado de la tele
let acc = null; // el acceso se crea un poco más abajo; quien lo usa antes, lo hace al llamar
// registro con redacción: el token maestro, la clave del Gateway, los ?t= y los Bearer nunca llegan al journal
let gwKey = () => CFG.GATEWAY_KEY;                          // la clave vigente del Gateway (la cambia gw al crearse)
const log = createLog({ secrets: () => [...(acc ? [acc.masterToken()] : []), ...(gwKey() ? [gwKey()] : [])], debug: DEBUG });
// antes de leer nada: la carpeta de estado (0700) con lo que hubiera en las ubicaciones antiguas
prepareStateDir(CFG, log.info);
const ws = createWs();
const sessions = createSessions({ clients: ws.clients, acc: () => acc });
const { devOf, meOf } = sessions;
let cdp = null;
// el ambiente lo pone el reposo, que se crea más abajo (solo se pide al difundir, cuando ya existe)
const cdpUp = () => !!(cdp && cdp.ready && cdp.session);   // Chrome (la pantalla) conectado: el estado y los avisos
// los avisos sin ver se crean más abajo (después del reposo, que ya los consulta al arrancar): hasta entonces, ninguno
/** @type {ReturnType<typeof createMissed> | null} */ let missed = null;
/** @type {ReturnType<typeof createSaved> | null} */ let saved = null;   // los guardados del gateway, igual
const unseen = () => (!!missed && missed.count() > 0) || (!!saved && saved.count() > 0);      // el estado de la tele y el icono del reposo (solo el booleano)
const tv = createTvState({ cdpUp, clients: ws.clients, ambient: () => idle.ambient(),
  gateway: () => gw.status(), unseen, permsOf: c => acc.permsOf(devOf(c)) });
const { state, publicState, stateFor, broadcast } = tv;

// ───────────────────────── Chrome (CDP): lo que pasa en la pestaña activa se reparte entre las capacidades
// (los ganchos solo se disparan tras cdp.connect(), al final, cuando todas las capacidades ya existen)
cdp = createCdp({ port: CDP_PORT, log, hooks: {
  onDown() { tv.clearPage(); pagePoll.reset(); keyboard.focusSet(null); talkView.reset(); broadcast(); },
  onActivating() { keyboard.focusSet(null); },
  onAttached(t, from) {
    if (t && t.url !== state.url) idle.onNav(t.url); // otra pestaña delante (Netflix o la de siempre): la isla y el ambiente se repasan
    if (t) { state.title = t.title; state.url = t.url; if (!steerAdmin) guardPage(t.url); } // también una pestaña nueva que abrió la web
    pagePoll.reset(); // otra pestaña: la reproducción se mide desde cero…
    // …y la conversación se vuelve a inyectar en ella: con la capa a la vista, ya, tal como se ve en la que se deja (`from`,
    // desde cdp.show, que espera a que esté pintada antes de traer la pestaña al frente)
    const painted = talkView.reset({ tab: true, from });
    spotify.page.attached();
    keyboard.watchFocus();
    broadcast();
    return painted;
  },
  onLeft(call) { return talkView.leave(call); }, // la pestaña que se deja (ya detrás): su capa se quita en seco
  onPage(t) {
    const moved = t.url !== state.url;
    state.title = t.title; state.url = t.url;  // antes de los avisos: la conversación decide su formato con la URL nueva
    if (moved) {
      if (!t.url.startsWith(SELF + '/')) stage.leave(); // fuera del escenario (también por «atrás» o un clic): ni su cierre programado
      idle.onNav(t.url); pagePoll.reset(); talkView.reset();
      if (/^https?:\/\//.test(t.url) && !t.url.startsWith(SELF + '/') && !createNetflix.isNetflix(t.url)) { // Netflix lo apunta su propio gancho (src 'netflix'); aquí no, o saldría doble: solo la web de fuera, no nuestras pantallas
        let host = '', url = t.url; try { const u = new URL(t.url); host = u.hostname; u.hash = ''; url = u.href; } catch {} // sin #fragmento: ahí van los tokens OAuth
        if (publicHost(host)) logUse({ src: 'web', title: t.title || host, url }); // las direcciones de casa no van a Recientes
      }
      if (!steerAdmin) guardPage(t.url);
    }
    broadcast();
    spotify.page.changed(t.url); // al cambiar de página dentro de Spotify (o llegar a él) se repasa el retoque
  },
  onActiveGone(hasNext) { keyboard.focusSet(null); if (!hasNext) broadcast(); },
  onDetached() { keyboard.focusSet(null); broadcast(); },
  onBinding(name, payload) { // avisos desde la página (solo de la sesión activa)
    if (name === '__tvFocus') { try { keyboard.focusSet(JSON.parse(payload)); } catch {} }
    if (name === FORM_BINDING) talkView.fromPage(payload); // la capa del agente arrastrada con el puntero de la tele
  },
} });
const pointer = createPointer({ script: path.join(ROOT, 'pointer.py'), display: CFG.DISPLAY, disabled: NO_POINTER, log });
const pipewire = createAudio({ runtimeDir: CFG.XDG_RUNTIME_DIR });
// con TV_ADB la tele Google TV por ADB: su volumen es el único (PipeWire se deja al 100 % al arrancar)
const androidTv = CFG.ADB ? createAndroidTv({ addr: CFG.ADB, input: CFG.INPUT, tdt: CFG.TDT, log }) : null;
if (androidTv && !CFG.INPUT) log.info('tele: TV_ADB puesto pero TV_INPUT vacío: nunca se verá Fogar TV delante (pon TV_INPUT en screen.env)');
const audio = androidTv || pipewire;
// con la capa del agente a la vista sondea también sin mandos: de ahí sale el paso del panel a la píldora
const pagePoll = createPagePoll({ cdp, state, broadcast, watched: () => ws.clients().size > 0,
  active: () => talkView.watching(), onPlayback: on => talkView.playback(on) });

// ───────────────────────── acceso: token maestro, dispositivos, roles y emparejamiento
// el código de emparejar se pinta encima de lo que haya en la tele, con sus tokens (si no se leen, su pila de reserva)
const tvPair = createPairScreen(cdp, () => { try { return readTokens(PUB); } catch { return ''; } });
acc = createAccess({ files: CFG.FILES, adminUrl: CFG.ADMIN_URL, log, sessions: sessions.forAccess, tv: tvPair });
const limiter = createRateLimiter({ max: 5, ms: 60_000 }); // 5 fallos -> 60 s bloqueada esa IP

// ───────────────────────── capacidades
const keyboard = createKeyboard({ cdp, log, clients: ws.clients, devOf });
const stage = createStage({ cdp, state, cfg: CFG, nav: u => control.nav(u) });
// registro de uso local; los ganchos nunca deben romper a quien los llama
const usage = createUsage({ store: createJsonStore(CFG.FILES.usage, { fallback: [] }), enabled: () => !!(/** @type {any} */ (idle.run({ op: 'get' }))).cfg.usage });
const logUse = e => { try { usage.add(e); } catch (err) { log.info('uso:', err.message); } };
const pause = ms => new Promise(r => setTimeout(r, ms));
const netflix = createNetflix({ cdp, cfg: CFG, store: createJsonStore(CFG.FILES.netflix, { fallback: {} }), log: log.info, onLeave: () => {
    nfxWatch.soon();
    const l = netflix.last(); // (solo si es reciente: sin /watch/ el vid es el anterior) vid = id del capítulo: find lo resuelve contra «seguir viendo»; si no está, el título guardado
    if (l && l.vid && Date.now() - l.at < 5000) logUse({ src: 'netflix', title: nfxWatch.find({ id: l.vid })?.title || l.title || '', url: 'https://www.netflix.com/watch/' + l.vid });
  },
  // con la conversación en el panel: la tarjeta de la serie, un respiro para verla y su ▶; luego Netflix al frente
  beforePlay: async t => {
    const card = nfxWatch.media('play', t);
    if (!card || !talkView.media(card)) return;
    await pause(1100); talkView.mediaState('press'); await pause(450);
  } });
// «Seguir viendo» e historial de Netflix: lo lee una pestaña oculta de vez en cuando; lo usan el reposo y el agente
const nfxWatch = createWatch({ cdp, netflix, store: createJsonStore(CFG.FILES.watching, { fallback: {} }), log: log.info, onChange: () => idle.nfxChanged(), self: SELF });
// Con `pid` (el perfil enlazado de quien pregunta, por el gateway) va directo a su lectura: las tarjetas son del perfil por
// defecto y no se pintan, y sus títulos no van al log
const nfxOps = nfxWatch.ops;
netflix.extend({ ...nfxOps,
  // «¿qué estoy viendo?»: además de la respuesta para el agente, la lista con sus imágenes en la conversación
  watching: m => {
    if (m.pid) return nfxOps.watching(m);
    // «¿por dónde voy de X?»: la tarjeta grande de esa serie (la que diga el agente o, si no, la que se nombra en la
    // pregunta); si no, la lista de lo que está a medias
    const it = m.title ? { title: m.title } : nfxWatch.named(talkView.asked());
    const one = it ? nfxWatch.media('play', it) : null;
    const card = one || nfxWatch.media('list'), shown = !!card && talkView.media(card);
    log.info(`netflix: «qué estoy viendo»${m.title ? ' de «' + m.title + '»' : ''} (tarjeta en la conversación: ${shown ? 'sí' : card ? 'no, la capa no la admite ahora' : 'no, sin datos'})`);
    return nfxWatch.watching(m.title);
  },
  // «¿qué he visto últimamente?»: además de los días, las últimas series con sus imágenes en la conversación
  history: m => {
    if (m.pid) return nfxOps.history(m);
    const card = nfxWatch.media('recent'), shown = !!card && talkView.media(card);
    log.info(`netflix: «qué he visto» (tarjeta en la conversación: ${shown ? 'sí' : card ? 'no, la capa no la admite ahora' : 'no, sin datos'})`);
    return nfxWatch.history();
  },
  // «¿qué es lo último que estaba viendo?»: la respuesta y su tarjeta con el ▶ sin pulsar (no se pone nada)
  last: m => {
    if (m.pid) return nfxOps.last(m);
    const r = nfxWatch.last(), card = r.error ? null : nfxWatch.media('play', r), shown = !!card && talkView.media(card);
    log.info(`netflix: «lo último que veía»: ${r.title || r.error}${shown ? ' (tarjeta en la conversación)' : ''}`);
    return r;
  },
  play_last: async m => {
    if (m.pid) return nfxOps.play_last(m);
    const r = await nfxWatch.playLast();
    log.info(`netflix: «ponme lo último»: ${r.error || r.last}`);
    return r;
  } });
// YouTube: el vídeo se busca en una pestaña de fondo y se pone en la de siempre (por control.nav); con la conversación en
// el panel, antes su tarjeta con la miniatura y su ▶. La búsqueda ya ha llevado su rato: se navega en cuanto la tarjeta
// se ve, y el ▶ se pulsa mientras YouTube carga (el reposo, con la tarjeta, sigue a la vista hasta que se pinta)
const youtube = createYoutube({ cdp, nav: u => control.nav(u), key: k => keyboard.key(k), self: SELF, log: log.info,
  beforePlay: async card => {
    if (!talkView.media(card)) return;
    setTimeout(() => talkView.mediaState('press'), 650).unref?.();
    await pause(900);   // con menos no llega a verse en el reposo (probado en la tele: con 400 ms salió ya sobre YouTube)
  } });
// ¿quién llevó el navegador? Desde que quien no es admin lo toca (una orden, el puntero, un reciente), la página a la que se
// llega (tras una redirección, un enlace, «atrás» o una pestaña nueva) se repasa como la orden nav: una dirección de casa o
// de este equipo vuelve a la pantalla de inicio. Solo lo levanta un admin abriendo una dirección (nav), no un gesto suyo
// sobre una web que quizá dejó otro
const STEER = new Set(['nav', 'click', 'clicktext', 'back', 'forward', 'key', 'text', 'field']);
let steerAdmin = false;
/** @param {any} m @param {any} P */
function steered(m, P) {
  if (P.admin) { if (m.t === 'nav' || m.t === 'home') steerAdmin = true; return; }
  if (STEER.has(m.t) || (m.t === 'idle' && (m.op === 'recent' || m.op === 'focus'))) steerAdmin = false;
}
/** @param {string} url */
const ownPage = url => url.startsWith(SELF + '/') || url === CFG.HOME_URL;
/** @param {string} url */
async function guardPage(url) {
  if (!/^https?:\/\//i.test(url) || ownPage(url)) return;
  if ((await publicUrlError(url).catch(() => undefined)) !== 'not_allowed' || steerAdmin || state.url !== url) return;
  log.warn('[nav] dirección no pública tras una orden sin permiso de admin: vuelta al inicio');
  control.nav(CFG.HOME_URL).catch(() => {});
}
/** Recientes: solo webs públicas. @param {string} url */
const webRecent = url => { try { return publicHost(new URL(url).hostname); } catch { return false; } };
// tv_open / tv_open_app con `layout`: Fogar elige el formato de la conversación para la página que abre. Abrir la misma
// URL (o recargar) es un documento nuevo sin cambio de URL: onPage no lo ve y se avisa desde aquí
const control = createControl({ cdp, state, broadcast, key: keyboard.key, audio, cfg: CFG, leaveStage: () => stage.leave(), netflix,
  onLayout: (url, layout) => talkView.agentLayout(layout, url), onNavigate: () => talkView.navigating(), onReload: () => { pagePoll.reset(); talkView.reset(); } });
const spotify = createSpotify({ cdp, cfg: CFG, log, clients: ws.clients, idle: () => idle, tvAudio: androidTv && { set: v => control.volSet(v) } });
const idle = createIdle({
  PUB, SELF, file: CFG.FILES.idle, place: CFG.PLACE, cdp, nav: control.nav, state, onWatch: () => spotify.now.poll(5000).then(n => idle.setMusic(n)),
  onPlay: m => logUse({ src: 'spotify', title: m.context?.name || m.album || m.title, url: m.context?.uri || '' }),
  // Recientes (A3): del registro de uso; se vuelve por el camino de siempre (Netflix retoma el minuto)
  recents: () => usage.recents(), forget: key => usage.forget(key),
  onRecent: r => (r.src === 'netflix' ? netflix.play({ id: r.url.split('/watch/')[1], title: r.title })
    : r.src === 'spotify' ? spotify.spotify({ a: 'uri', uri: r.url }) : webRecent(r.url) ? control.nav(r.url) : { error: 'Esa dirección no se puede abrir desde aquí' }),
  stageKind: () => stage.stage.kind, onAmbient: () => broadcast(), unseen, log: log.info,
  // OK en el inicio (A2): la tarjeta de Netflix retoma esa serie; la de Spotify (o «ahora suena») pausa o reanuda
  onFocusOk: (src, b) => (src === 'netflix' ? netflix.play({ id: String(b.items[0].id), title: b.items[0].title })
    : spotify.spotify({ a: b ? (b.state === 'playing' ? 'pause' : 'play') : 'playpause' })), nfxRecent: () => { const l = netflix.last(); return l ? { at: l.at, items: nfxWatch.forIdleLast(l) } : null; },
});
// Fogar Gateway (voz): la conexión (src/gateway/link.js) guarda a qué gateway y con qué clave (gateway.json) y si funciona;
// sin dirección o sin clave todo se comporta como un Gateway caído
// Herramientas para el agente (#480): la tele declara sus tv_* al gateway al abrir /events y atiende cada llamada en proceso,
// con las mismas órdenes que el mando y los permisos de quien habla según el gateway: un miembro de la casa (GATEWAY_DEV;
// decisión de Sito: no el token maestro) o, si es un admin/owner en su privada, admin (GATEWAY_ADMIN_DEV), y lo mismo que da
// su API (/api/state, /api/events). quiet: sus argumentos no van al registro (TV_DEBUG)
// el agente en el turno que abrió un mando de la tele (su conversación, o sin datos para saberlo) no puede más que ese mando:
// sus permisos y los del agente, lo menor (un invitado no consigue por el agente lo que su mando le niega)
function agentCmd(m, who) {
  if (who && who.admin) return run(m, null, { dev: GATEWAY_ADMIN_DEV, quiet: true });
  const ws = talk.asker(), conv = gw.conversation();
  const mine = !!ws && !(who && who.conversation && conv && who.conversation !== conv);
  if (!mine) return run(m, null, { dev: GATEWAY_DEV, quiet: true });
  const dev = devOf(ws);
  if (dev && dev.gone) return Promise.resolve({ error: 'acceso retirado' });
  return run(m, null, { dev: GATEWAY_DEV, asker: dev, quiet: true, perms: permMeet(acc.permsOf(GATEWAY_DEV), acc.permsOf(dev)) });
}
const gwTools = createGatewayTools({ log, normUrl: control.normUrl, self: [SELF, CFG.PUBLIC_URL],
  io: { cmd: (m, who) => agentCmd(m, who), state: async () => ({ ...publicState(), stage: stage.stage.kind, askBusy: talk.busy() || talk.speaking() }),
    events: async since => ({ last: stage.lastEvent(), events: stage.events.filter(e => e.n > since), stage: stage.stage.kind, data: stage.stage.data }) },
  profiles: () => netflix.profileIds().map(p => ({ id: p.id, label: [...('Netflix · ' + p.name)].slice(0, 64).join('') })) });   // por caracteres: sin medio emoji
const gw = createGatewayLink({ store: createGatewayStore(path.join(CFG.STATE_DIR, 'gateway.json')),
  envUrl: CFG.GATEWAY_URL, envKey: CFG.GATEWAY_KEY, agent: CFG.AGENT, log, tools: gwTools,
  onChange: s => { if (saved && ['checking', 'unpaired', 'revoked', 'incompatible'].includes(s.status)) saved.clear(); broadcast(); } });
gwKey = gw.key;
const gateway = createGatewayFeature({ link: gw, name: CFG.NAME, agent: CFG.AGENT, port: CFG.GATEWAY_PORT, log });
gw.check();
// sin clave y con un gateway en este equipo, la tele se empareja sola (solo 127.0.0.1; con clave, revocada, olvidada o con
// una dirección escrita a mano no toca nada). Arranca cuando el servidor ya escucha en 127.0.0.1 (abajo, en listen): una
// segunda instancia que no puede escuchar no crea un cliente en el gateway
const autoPair = createAutoPair({ link: gw, pairLocal: gateway.pairLocal, log, port: CFG.GATEWAY_PORT, name: CFG.NAME });
// avisos que la tele no pudo enseñar (los apunta la tarea del aviso; el mando los lista con la orden `missed`)
missed = createMissed({ store: createJsonStore(CFG.FILES.missed, { fallback: [] }), log, saved: () => saved,
  onChange: () => { broadcast(); idle.refresh(); } });   // el mando y el icono del reposo (solo el booleano)
const speaker = createSpeaker({ runtimeDir: CFG.XDG_RUNTIME_DIR, cmd: CFG.SPEAKER_CMD, log });
// baja solo el stream de Spotify mientras habla un aviso (duck.down() antes de la voz, duck.up() al acabar o cortarse)
const duck = createDuck({ runtimeDir: CFG.XDG_RUNTIME_DIR, log });
// la conversación en la tele (public/tv-agent.js, se inyecta una vez por página). `context` se lee en cada pintada:
// `page` (URL, escenario, reposo) decide el formato (src/tv/agent-form.js: app de contenido → píldora) y `playback`
// (vídeo grande que avanza, de page-poll; no `media`, que salta con un tráiler) es la reserva y el tinte. El escenario
// sale de la URL (stageOf), no de stage.kind: se sale de él también sin control.nav («atrás», un clic)
const agentCtx = () => {
  const a = idle.agentContext(), pb = state.playback === true;
  return { ctx: pb ? 'video' : a.idle ? (a.music ? 'music' : 'idle') : 'web', playback: pb,
    page: { url: state.url || '', stage: stageOf(state.url, SELF), idle: a.idle },
    night: a.night, calm: a.calm, glass: a.glass, colors: a.colors };
};
// la pregunta del turno, ya final: si es por lo que se ve en Netflix, su tarjeta al momento (sin esperar al agente)
const talkView = createTalkView({ cdp, pub: PUB, log: log.info, context: agentCtx, onAsk: text => {
  const i = intentOf(text, nfxWatch.named(text));
  if (!i) return;
  const card = i.kind === 'play' ? nfxWatch.media('play', i) : i.kind === 'last' ? (r => (r.error ? null : nfxWatch.media('play', r)))(nfxWatch.last())
    : nfxWatch.media(i.kind === 'recent' ? 'recent' : 'list');
  const shown = !!card && talkView.media(card);
  log.info(`netflix: pregunta reconocida (${i.kind}): tarjeta en la conversación: ${shown ? 'sí' : card ? 'no, la capa no la admite ahora' : 'no, sin datos'}`);
} });
// al apagar o pasar a Tele: el vídeo de la página y Spotify en la tele, en pausa (si suenan; los errores no cuentan)
async function pauseMedia() {
  await cdp.call('Runtime.evaluate', { expression: '(()=>{const v=document.querySelector("video");if(v&&!v.paused)v.pause()})()' }).catch(() => {});
  try {   // solo si suena en la tele (spotifyd), no en el móvil de nadie
    const n = await spotify.now.poll(3000);
    if (n?.playing && n.device?.name === CFG.SP_DEVICE) await spotify.spotify({ a: 'pause' });
  } catch {}
}
const tele = androidTv ? createTele({ tv: androidTv, state, broadcast, watched: () => ws.clients().size > 0, pause: pauseMedia, onOff: () => idle.fresh(), log }) : null;
const talk = createTalk({ gw, cfg: CFG, media: () => state.media, view: talkView, speaker, log });
// avisos del agente (y turnos de otros aparatos) que llegan por /events: tarjeta, voz o «sin ver», según cómo esté la tele
// al llegar (src/features/notice-policy.js); con Chrome caído (screen) no se puede pintar y va a «sin ver». Spotify
// «suena» si el último «ahora suena» (el de nowplaying.js, el que usa el reposo) dice que suena en este altavoz
// (spotifyd); la hora es la local de TV_TZ. Esperan mientras haya un turno propio o su voz siga sonando. Antes de
// decidir se mira la tele de verdad, haya mandos o no (refresh: el vídeo de la página, Spotify y, con ADB, la entrada),
// con un tope corto en notices.js: si tarda o falla, se decide con lo último que se sabe.
const noticeHour = () => {
  try { return Number(new Intl.DateTimeFormat('en-GB', { timeZone: CFG.PLACE.tz, hour: 'numeric', hourCycle: 'h23' }).format(new Date())) % 24; }
  catch { return new Date().getHours(); }
};
const notices = createNotices({ link: gw, night: CFG.NOTICE_NIGHT, view: talkView, speaker, duck, missed, log, busy: () => talk.engaged(),
  refresh: () => Promise.all([pagePoll.poll(true), spotify.now.poll(2000), tele ? tele.fresh() : null]),
  policyCtx: () => {
    const n = spotify.now.get();
    return { known: !!CFG.ADB, power: state.tv ? state.tv.power : null, src: state.tv ? state.tv.src : null, media: state.media,
      music: !!(n && n.playing && n.device && n.device.name === CFG.SP_DEVICE), hour: noticeHour(), screen: cdpUp() };
  } });
// temporizadores y avisos guardados del gateway: la isla y el reposo mientras corren; al acabar, la misma cola de avisos
saved = createSaved({ link: gw, idle, notices, log, onChange: () => { broadcast(); idle.refresh(); } });

// ───────────────────────── órdenes: cada una con su permiso al lado, en su capacidad
const commands = createCommands({ permsOf: acc.permsOf, onUse: () => idle.touch(), log });
// abrir Netflix o poner un título cambia de pestaña sin pasar por control.nav: la conversación espera igual a verla pintada
const netflixCommands = netflix.commands.map(c => ({ ...c, run: (/** @type {any} */ m, /** @type {any} */ ctx) => {
  if (m && (m.op === 'open' || m.op === 'play')) talkView.navigating();
  return c.run(m, ctx);
} }));
// con la tele por ADB, lo que necesita la pantalla pone antes Fogar TV delante (encender o volver de Tele)
const screen = tele ? (/** @type {any[]} */ l) => tele.withScreen(l, createTele.SCREEN) : (/** @type {any[]} */ l) => l;
for (const list of [talk.commands, gateway.commands, netflixCommands, youtube.commands, stage.commands, keyboard.commands, control.commands, spotify.commands, idle.commands, missed.commands,
  createAccessCommands({ acc, meOf }), tv.commands, ...(tele ? [tele.commands] : [])]) commands.register(screen(list));

/** Una orden del mando (sock), de la API o del MCP (ctx.dev), o del agente por el gateway (GATEWAY_DEV), con los permisos de su dispositivo. */
async function run(m, sock, ctx = {}) {
  if (!m || typeof m !== 'object') return { error: 'mensaje no válido' };
  const dev = sock ? devOf(sock) : ctx.dev || null;
  if (sock && sock.devId && (!dev || dev.gone)) return { error: 'acceso retirado' };
  steered(m, ctx.perms || acc.permsOf(dev));
  return commands.dispatch(m, { dev, ws: sock, quiet: !!ctx.quiet, perms: ctx.perms || null, asker: ctx.asker || null });
}

// ───────────────────────── transporte: HTTP (rutas + estáticos) y WebSocket
// {{TV_NAME}} en el HTML y el manifiesto; secure: el mando abierto por http salta a la URL https (micrófono para la voz)
// nombres admitidos además de los de casa: la dirección pública del mando (Tailscale Serve/Funnel) y la de los enlaces de admin
const HOSTS = new Set([CFG.PUBLIC_URL, CFG.ADMIN_URL].filter(Boolean).map(u => { try { return new URL(String(u)).hostname.toLowerCase(); } catch { return ''; } }).filter(Boolean));
const statics = createStatic({ dir: PUB, vars: { TV_NAME: CFG.NAME }, secure: CFG.PUBLIC_URL });
const handler = createHttp({
  routes: [
    ...createApiRoutes({ limiter, auth: acc, run, stateFor, stage, agentBusy: () => talk.busy() || talk.speaking() }),
    ...createPairRoutes({ acc, limiter, adminOnline: () => sessions.adminSockets().length > 0, tvReady: tvPair.ready }),
    // conectar (o cambiar) la cuenta de Spotify de la tele: solo un admin
    ...spotify.httpRoutes({ ...limiter, okToken: t => !!acc.okToken(t) && !!acc.permsOf(acc.tokenDev(t) || (acc.isMaster(t) ? null : /** @type {any} */ ({ role: 'guest' }))).admin }),
    manifestRoute(statics, acc.tokenDev),
    ...stage.routes,
    ...idle.routes,
    ...nfxWatch.routes,
    ...youtube.routes,
  ],
  fallback: statics.serve,
  hosts: HOSTS,
});
const onUpgrade = ws.wire({
  log, limiter, auth: acc, run, hosts: HOSTS,
  local: { '/idle-ws': (req, socket, head) => idle.upgrade(req, socket, head) }, // datos de la pantalla en reposo
  onStageSocket: stage.onSocket,
  onBinary: talk.onBinary,
  onClose: talk.onClose,
  onLine(s, sock) {                                  // el puntero real y el scroll, como el teclado, piden «abrir webs»
    const P = acc.permsOf(devOf(sock));
    if (!P.web) return;
    if (!P.admin) steerAdmin = false;
    if (/^[cb] /.test(s) && !/^[cb] [123]( [01])?$/.test(s.trim())) return;   // solo los botones del mando (1 y 3; 2 se deja)
    idle.touch();
    if (s.charCodeAt(0) === 119) pagePoll.soon();  // "w": scroll desde el mando, el carril se sondea más a menudo
    pointer.line(s);                                 // "m dx dy", "w dx dy", "c 1", "b 1 1"...
  },
  greet: sock => [
    stateFor(acc.permsOf(devOf(sock))), meOf(sock), keyboard.focusFor(sock), ...talk.greet(sock), // el móvil del intercambio que vuelve: su control de formato
    ...(acc.permsOf(devOf(sock)).admin ? acc.pairing.pendingAsks().map(p => ({ t: 'pairreq', ...p })) : []), // peticiones de acceso pendientes
  ],
});

// ───────────────────────── arranque
acc.start();
listen({ port: PORT, handler, onUpgrade, log, onListening: () => { if (CFG.AUTOPAIR) autoPair.start(); } });
ws.start();
pagePoll.start();
cdp.connect();
nfxWatch.start();                                     // primera lectura al minuto; después, cada 3 h y tras ver Netflix
pointer.start();
control.volRead();
if (tele) {
  // PipeWire al 100 % y sin silencio (set-volume no lo quita): si no, el sonido depende de dos volúmenes
  pipewire.set(100).then(() => pipewire.unmute()).then(() => pipewire.read())
    .then(v => { if (!v) log.info('tele: PipeWire no responde (¿sin salida de audio?): no se ha dejado al 100 % sin silencio'); });
  tele.start();
}
// al apagar, la música vuelve antes de salir (con tope de 1,5 s): un reinicio durante un aviso no la deja baja
process.on('SIGTERM', () => { shutdown({ autoPair, notices, duck, androidTv, log, exit: code => process.exit(code) }); });

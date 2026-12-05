'use strict';
// Las herramientas `tv_*` de la tele, en un solo sitio: nombre, descripción, esquema (zod) y manejador. Las usan el MCP
// `tv-canvas` (mcp/server.js, por HTTP) y el gateway (src/gateway/tools.js, en proceso) mientras convivan.
// `z` se inyecta: el MCP pasa su zod 3 (el de su SDK) y el servidor zod/v4 (para sacar el JSON Schema); por eso los
// esquemas usan solo lo que es igual en los dos (z.record con clave y valor, nada de .strict()).
// `run(args, io)`: io = { cmd(m), state(), events(since), audience? }. Devuelve el JSON de la orden ({error} si falla).
//   audience: el público de la llamada del gateway ({kind, user_id?, profile?}); el MCP no lo trae (uso de siempre).
// `text(j, args)`: lo que dice el MCP si va bien (si no, el JSON). `image`: el MCP la devuelve como imagen.
// `timeout_s`: lo que espera el gateway (20). El nivel de cada una para el gateway está en src/gateway/tools.js (LEVEL).

// lo de Netflix que es de una persona: solo con el perfil enlazado de quien pregunta (nunca el de por defecto)
const NETFLIX_PERSONAL = new Set(['watching', 'history', 'last', 'play_last']);
const NETFLIX_OP = { open: 'open', play: 'play', search: 'search', profiles: 'profiles', set_default_profile: 'setprofile', watching: 'watching', history: 'history', last: 'last', play_last: 'play_last', refresh: 'refresh' };
// formato de la conversación en la tele para la página que se abre (lo mismo que FORMS de remote/src/tv/agent-contract.js;
// test/unit/agent-form.test.js comprueba que coinciden)
const LAYOUTS = ['pill', 'panel'];

/** @param {any} z */
function defineTools(z) {
  const layout = z.enum(LAYOUTS).optional().describe('pill when the page is meant to be watched full screen (a video, a photo gallery, a map); ' +
    'default keeps the conversation panel. Streaming apps already get the pill.');
  const any = () => z.record(z.string(), z.any());
  /** @typedef {{ cmd: (m: any) => Promise<any>, state: () => Promise<any>, events: (since: number) => Promise<any>, audience?: any }} Io */
  /** @type {{ name: string, description: string, shape: Record<string, any>, run: (a: any, io: Io) => Promise<any>, text?: (j: any, a: any) => string, image?: boolean, timeout_s?: number }[]} */
  const tools = [
    {
      name: 'tv_state', shape: {},
      description: 'Current state of the TV browser: page title, URL, volume, tv: { power, src } (the TV itself over ADB: power on/off, src fogar = Fogar TV / tv = Google TV; null when TV control is not set up), whether a video is playing (media: 1 playing, 0 paused, -1 no video) and what is on the stage.',
      run: (a, io) => io.state(),
    },
    {
      name: 'tv_open',
      description: 'Open a URL on the TV. Bare text is turned into a Google search. Only http/https (through Fogar, only public websites: not the home network nor this TV). For Netflix use tv_netflix; to put a YouTube video on, tv_youtube.',
      shape: { url: z.string().describe('Full URL, a domain, or search text'), layout },
      run: ({ url, layout }, io) => io.cmd({ t: 'nav', url, ...(layout ? { layout } : {}) }), text: () => 'Opened',
    },
    {
      name: 'tv_open_app',
      description: 'Open a streaming app on the TV, optionally searching inside it (just shows the app or its results; plays nothing). To play something use tv_netflix (Netflix) or tv_youtube (YouTube): they find it and play it in one call. Only for other cases, after opening use tv_screenshot / tv_links / tv_click_text.',
      shape: { app: z.enum(['youtube', 'netflix', 'spotify', 'home']), query: z.string().optional().describe('Search text inside the app'), layout },
      run: ({ app, query, layout }, io) => {
        const q = encodeURIComponent(query || '');
        const url = app === 'youtube' ? (query ? `https://www.youtube.com/results?search_query=${q}` : 'https://www.youtube.com/')
          : app === 'netflix' ? (query ? `https://www.netflix.com/search?q=${q}` : 'https://www.netflix.com/browse')
            : app === 'spotify' ? (query ? `https://open.spotify.com/search/${q}` : 'https://open.spotify.com/') : null;
        return io.cmd(app === 'home' ? { t: 'home' } : { t: 'nav', url, ...(layout ? { layout } : {}) });
      },
      text: (j, a) => 'Opened ' + a.app,
    },
    {
      name: 'tv_netflix', timeout_s: 45,   // leer el perfil de otra persona tarda ~10-15 s
      description: 'Netflix on the TV, fast: open it, or play a title in one call (finds it, opens it and resumes where the profile left off; ~2-3 s). To put something on use play directly: it searches by itself (do not search or open first). Prefer this over tv_open_app + clicks. Profile: the default one unless the user names another (e.g. "en el perfil de Carmen"); through Fogar always the default one, and set_default_profile is not available. If the result has candidates, the title was not an exact match: tell the user what is playing and offer the others (play them with id). ' +
        'What the user is watching (default profile, also from other devices): watching = series and films in progress, with episode and how much is left (with title: only that one, for "¿por dónde voy de X?"); history = what was watched, by day, and the most watched; ' +
        'last = answers "¿qué es lo último que estaba viendo?" (only tells; shows its card on the TV; plays NOTHING); ' +
        'play_last = PLAYS it, only when the user asks to put it on ("ponme lo último", "sigue con lo de ayer"). A question is never a request to play. ' +
        'refresh = read it again now (~10 s; it is also read on its own every few hours and after watching Netflix). ' +
        'Through Fogar, watching/history/last/play_last are personal: they use the Netflix profile linked to whoever asks, only in their private conversation; error personal_data means there is none: say so without insisting.',
      shape: {
        action: z.enum(['open', 'play', 'search', 'profiles', 'set_default_profile', 'watching', 'history', 'last', 'play_last', 'refresh']),
        title: z.string().optional().describe('Series or film title to play or search'),
        id: z.string().optional().describe('Netflix title id from candidates/search results'),
        profile: z.string().optional().describe('Netflix profile name, only if the user asks for a specific one'),
      },
      run: ({ action, title, id, profile }, io) => {
        const op = NETFLIX_OP[/** @type {keyof typeof NETFLIX_OP} */ (action)];
        if (io.audience && NETFLIX_PERSONAL.has(action)) {
          // por el gateway, lo personal es de quien pregunta: su perfil enlazado o nada (el `profile` del agente no cuenta)
          const pid = io.audience.kind === 'person' && typeof io.audience.profile === 'string' ? io.audience.profile : '';
          if (!pid) return Promise.resolve({ error: 'personal_data' });
          return io.cmd({ t: 'netflix', op, title, id, pid });
        }
        return io.cmd({ t: 'netflix', op, title, query: title, id, profile });
      },
    },
    {
      name: 'tv_youtube', timeout_s: 30,
      description: 'YouTube on the TV, fast: play a video in one call (~3-4 s). play searches YouTube for query, takes the first real video ' +
        '(not ads nor Shorts), opens it full screen and waits until it plays: use it directly with what the user asked for (e.g. "música lofi"), ' +
        'do not open or search first. The result says what is playing (title); candidates are the next results: offer them if the user wants another ' +
        'and play one with id. ad = YouTube is showing an ad before the video (it starts by itself). search = only the results, plays nothing.',
      shape: {
        action: z.enum(['play', 'search']),
        query: z.string().optional().describe('What to look for on YouTube, as the user said it'),
        id: z.string().optional().describe('YouTube video id from candidates/search results (11 characters)'),
      },
      run: ({ action, query, id }, io) => io.cmd({ t: 'youtube', op: action, query, id }),
    },
    {
      name: 'tv_nav', description: 'Browser navigation on the TV: back, forward, reload, or go to the home screen.',
      shape: { action: z.enum(['back', 'forward', 'reload', 'home', 'fullscreen']) },
      run: ({ action }, io) => io.cmd({ t: action === 'fullscreen' ? 'fs' : action }), text: () => 'Done',
    },
    {
      name: 'tv_media', description: 'Control the video playing in the TV browser (Netflix, YouTube, any web video): play, pause (they leave it in that state: ' +
        'use them for "pausa" / "sigue"), playpause (toggle), or seek relative seconds (negative = back). Error no_video: there is no video on the page ' +
        '(for music use tv_spotify).',
      shape: { action: z.enum(['play', 'pause', 'playpause', 'seek']), seconds: z.number().optional().describe('Seconds to seek, e.g. 30 or -10') },
      run: ({ action, seconds }, io) => io.cmd(action === 'seek' ? { t: 'seek', s: seconds ?? 10 }
        : action === 'playpause' ? { t: 'pp' } : { t: 'pp', want: action }),
    },
    {
      name: 'tv_volume', description: "TV volume: up/down (1 point per step on the TV's own 0-100 scale when TV control is set up, 5% otherwise; optional repeat), mute toggle, or set an absolute level 0-100.",
      shape: { action: z.enum(['up', 'down', 'mute', 'set']), level: z.number().min(0).max(100).optional(), steps: z.number().int().min(1).max(20).optional() },
      run: async ({ action, level, steps }, io) => {
        if (action === 'set') return io.cmd({ t: 'volset', v: level ?? 50 });
        let r;
        for (let i = 0; i < (action === 'mute' ? 1 : steps || 1); i++) r = await io.cmd({ t: 'vol', d: action });
        return r;
      },
    },
    {
      name: 'tv_power', timeout_s: 30, description: 'Turn the TV on or off. Turning it on always lands on Fogar TV (HDMI). Works for guests.',
      shape: { state: z.enum(['on', 'off']) },
      run: ({ state }, io) => io.cmd({ t: 'power', on: state === 'on' }),
    },
    {
      name: 'tv_source', description: "Switch what the TV shows: fogar-tv (this canvas, HDMI) or tv (the TV's own Google TV home, for live TV). Anything opened on the canvas switches back to fogar-tv by itself.",
      shape: { source: z.enum(['fogar-tv', 'tv']) },
      run: ({ source }, io) => io.cmd({ t: 'src', s: source === 'tv' ? 'tv' : 'fogar' }),
    },
    {
      name: 'tv_channel', description: "Put a live TV (antenna/TDT) channel by its number on the TV's own channel list, e.g. 3 for «la 3». Turns the TV on if needed and leaves Fogar TV for the TV tuner. Only numbers: a channel name works only if you know its number on this TV.",
      shape: { number: z.number().int().min(1).max(9999) },
      run: ({ number }, io) => io.cmd({ t: 'channel', n: number }),
    },
    {
      name: 'tv_spotify',
      description: 'Control Spotify on the TV (the server is a Spotify Connect device, Premium account). Actions: status (short: what is playing, connected?), ' +
        'activate (move the music playing on another device — phone, headphones, computer — to the TV speaker; it keeps playing if it was: use it for ' +
        '"pon la música en la tele" / "pásalo a la tele"), ' +
        'now (full now-playing: track, album+year, artist photo, playing context (playlist/album), queue, shuffle/repeat, liked, volume, album-art colours), ' +
        'play, pause, playpause, next, prev, volume (level 0-100), seek (ms, or pos 0-1), shuffle (state true/false, omit to toggle), repeat (state off|context|track, omit to cycle), ' +
        'like (save/unsave the current track to "Tus me gusta"; state true/false, omit to toggle), queue (next up), queue_add (uri of a track), playlists (the user\'s playlists), recent (recently played), ' +
        'search_play (query + type track|album|artist|playlist: finds the best match and plays it — use this for "ponme X"), search (list candidates with URIs), uri (play a Spotify link/URI; with a playlist/album uri, offset = track uri to start there). ' +
        'If it reports Spotify not configured/connected or missing permissions, tell the user in one sentence. ' +
        'Through Fogar the account is the owner\'s: playlists, recent and the liked songs give personal_data and like is not available.',
      shape: {
        action: z.enum(['status', 'activate', 'now', 'play', 'pause', 'playpause', 'next', 'prev', 'volume', 'seek', 'shuffle', 'repeat', 'like', 'queue', 'queue_add', 'playlists', 'recent', 'search_play', 'search', 'uri']),
        ms: z.number().optional(), pos: z.number().min(0).max(1).optional(), state: z.union([z.boolean(), z.enum(['off', 'context', 'track'])]).optional(),
        offset: z.string().max(200).optional(),
        query: z.string().max(200).optional().describe('Search text, e.g. "Rosalía Despechá" or "lofi hip hop"'),
        type: z.enum(['track', 'album', 'artist', 'playlist']).optional().describe('What to search/play; default track. Use playlist for moods/genres, artist for "algo de X".'),
        level: z.number().min(0).max(100).optional(), uri: z.string().max(200).optional(),
      },
      run: async ({ action, query, type, level, uri, ms, pos, state, offset }, io) => {
        const r = await io.cmd({ t: 'spotify', a: action, query, type, v: level, uri, ms, pos, state, offset });
        if (action === 'now' && r && !r.error && r.colors) delete r.colors.hsl; // al agente le basta con los hex
        return r;
      },
    },
    {
      name: 'tv_key', description: 'Press a key in the TV browser (e.g. Enter, Escape, ArrowDown, Tab, Backspace, Space, or a single character).',
      shape: { key: z.string().max(20) }, run: ({ key }, io) => io.cmd({ t: 'key', k: key }), text: (j, a) => 'Pressed ' + a.key,
    },
    {
      name: 'tv_type', description: 'Type text into the focused field on the TV page (search boxes, forms). Never type passwords unless the user explicitly asks.',
      shape: { text: z.string().max(2000) }, run: ({ text }, io) => io.cmd({ t: 'text', v: text }), text: () => 'Typed',
    },
    {
      name: 'tv_links', description: 'List clickable elements currently visible on the TV page (text, href, x, y). Optional regex filter. Use it to find results/buttons.',
      shape: { filter: z.string().optional().describe('Case-insensitive regex on the element text') },
      run: ({ filter }, io) => io.cmd({ t: 'links', text: filter || '' }),
    },
    {
      name: 'tv_click_text', description: 'Click the first visible element whose text or aria-label matches a case-insensitive regex (e.g. "Reproducir|Play", "Perfil.*Ana").',
      shape: { text: z.string().max(120) }, run: ({ text }, io) => io.cmd({ t: 'clicktext', text }),
    },
    {
      name: 'tv_click_at', description: 'Click at viewport coordinates (CSS pixels of the screenshot returned by tv_screenshot at width 1280).',
      shape: { x: z.number(), y: z.number() }, run: ({ x, y }, io) => io.cmd({ t: 'click', x, y }), text: () => 'Clicked',
    },
    {
      // solo admin (adminQuiet): por el gateway, solo si habla un admin (y el gateway hoy no se la da al agente: nivel sensitive)
      name: 'tv_screenshot', image: true, description: 'Take a screenshot of what the TV browser is showing (DRM video frames may appear black).',
      shape: { width: z.number().int().min(320).max(1920).optional() },
      run: ({ width }, io) => io.cmd({ t: 'shot', w: width || 960 }),
    },
    {
      name: 'tv_present',
      description: 'Show a built-in animated template on the TV. kinds and data:\n' +
        '- tasks: {title, subtitle?, kicker?, items:[{id, text, done?, tag?, due?}]} — checklist with progress bar; items can be ticked on the TV.\n' +
        '- reminder: {title, text?, time?, icon?(emoji), kicker?} — big centered card. Use seconds to auto-dismiss.\n' +
        '- slides: {title?, autoplay?(seconds), index?, slides:[{kicker?, title?, subtitle?, bullets?:[], big?(huge number/text), image?(url), html?(not through Fogar)}]}\n' +
        'The previous page is restored when it closes. Update live with tv_update.',
      shape: { kind: z.enum(['tasks', 'reminder', 'slides']), data: any(), seconds: z.number().optional().describe('Auto-close after N seconds') },
      run: ({ kind, data, seconds }, io) => io.cmd({ t: 'present', kind, data, seconds }), text: (j, a) => 'Shown ' + a.kind,
    },
    {
      // HTML y scripts del agente en la tele: por el gateway, nivel sensitive (solo un admin; hoy, fuera del techo del agente)
      name: 'tv_show_html',
      description: 'Show your own full-screen HTML page on the TV (rich presentations, animations, dashboards, games). Viewport ≈ 1280x720 CSS px, dark TV, read from the sofa: big type, high contrast, no tiny UI. ' +
        'Self-contained; https images/fonts/scripts are allowed; fetch/XHR only reach the TV itself, but images and scripts load from any server, so never put private data in it. A global `tv` object is available: tv.onData(fn) receives live data (initial `data` and every tv_update), tv.emit(name, obj) sends events back (read with tv_events), tv.close() returns to the previous page.',
      shape: { html: z.string().max(1_000_000), data: any().optional().describe('Initial data for tv.onData'), seconds: z.number().optional() },
      run: ({ html, data, seconds }, io) => io.cmd({ t: 'show', html, data, seconds }), text: () => 'Shown',
    },
    {
      name: 'tv_update', description: 'Update the data of what is on the stage (template or custom HTML) live, without reloading — animations run. Objects are merged shallowly unless replace is true.',
      shape: { data: any(), replace: z.boolean().optional() },
      run: ({ data, replace }, io) => io.cmd({ t: 'stage', data, replace }), text: () => 'Updated',
    },
    {
      name: 'tv_close', description: 'Close the stage and return to the page that was open before.', shape: {},
      run: (a, io) => io.cmd({ t: 'close' }), text: () => 'Closed',
    },
    {
      name: 'tv_toast', description: 'Show a short notification card in the top-right corner over whatever is playing (even fullscreen video), then fade out. Good for reminders and confirmations.',
      shape: { title: z.string().max(120), text: z.string().max(400).optional(), icon: z.string().max(8).optional().describe('One emoji'), seconds: z.number().min(2).max(120).optional() },
      run: (a, io) => io.cmd({ t: 'toast', title: a.title, text: a.text, icon: a.icon, seconds: a.seconds }), text: () => 'Shown',
    },
    {
      name: 'tv_activity',
      description: 'Live Activity on the TV: a small black pill at the top centre, above whatever is showing (idle screen, web, fullscreen video), updated in real time — like Apple Live Activities. ' +
        'It expands briefly when created or updated (unless quiet), then stays compact. op=set creates/updates (same id = update), op=end removes, clear removes all, list shows them. ' +
        'Use seconds for a countdown timer (expands and pulses when it ends), elapsed for a running stopwatch, progress 0-1 for a progress ring, value for short text on the right (e.g. "2-1", "12 min"). ' +
        'Keep title short (2-4 words). Use ttl to auto-remove. Prefer this over toasts for things that last (timers, deliveries, a task in progress, a match score).',
      shape: {
        op: z.enum(['set', 'end', 'clear', 'list']).optional(),
        id: z.string().max(40).optional().describe('Stable id to update/end it later, e.g. "pasta-timer"'),
        title: z.string().max(80).optional(), subtitle: z.string().max(140).optional(),
        icon: z.string().max(8).optional().describe('One emoji'), accent: z.string().max(9).optional().describe('Hex colour, e.g. #ff9f0a'),
        seconds: z.number().optional().describe('Countdown length in seconds'), elapsed: z.number().optional().describe('Stopwatch: seconds already elapsed'),
        progress: z.number().min(0).max(1).nullable().optional(), value: z.string().max(16).optional(),
        priority: z.number().min(-10).max(10).optional(), quiet: z.boolean().optional().describe('Update without expanding'),
        ttl: z.number().optional().describe('Auto-remove after N seconds'), doneText: z.string().max(140).optional().describe('Subtitle when a countdown ends'),
      },
      run: (a, io) => io.cmd({ t: 'activity', ...a }),
    },
    {
      name: 'tv_idle',
      description: 'The TV idle screen (animated background by time of day or by the colours of the song playing, big clock, local weather if a location is set, now playing). ' +
        'op=show opens it now; op=get returns its settings and current profile (through Fogar, unless an admin asks: no location nor schedule); ' +
        'op=set (through Fogar, admins only) changes settings: mode (auto|day|evening|night|cinema), ' +
        'bed/wake ("HH:MM", fixed sleep schedule), perDay + week {mon:{bed,wake},…} for a per-weekday schedule, idleMin (minutes without use before it opens itself, 0 = never), ' +
        'dimMin (at night, minutes until only a faint clock remains), music (show Spotify), city/lat/lon/tz (weather location; lat/lon null = no weather), ' +
        'layout (rotar|margen|zonas|apilada: how clock, weather and music are arranged; rotar cycles them), rearrangeMin (minutes between rearrangements, 0 = never), calm (reduced motion), ' +
        'suggest ("Seguir viendo": {on, sources [{id: netflix|spotify|youtube, on}]}: one small card with whatever was used last, only if it was in the last 3 h, ' +
        'e.g. "Netflix · Estabas viendo · hace 40 min"; nothing at night or in cinema mode; the spotify entry follows music), netflix (on|off: legacy shortcut for suggest on + netflix on), ' +
        'privacy (guests mode: {on, show [netflix|spotify], until?}: hides personal things from the TV (the suggestion card and now playing) except the ids in show; ' +
        'turning it on lasts until 06:00 TV time next morning unless a future until (epoch ms) is given; use it for "hoy vienen invitados"), ' +
        'fresh (true|false: when the TV is switched off, Fogar TV goes back to the idle screen so it starts fresh; nothing is forgotten), ' +
        'usage (true|false: keep a local log of what was on screen, for Recents and future habit suggestions), ' +
        'glass (auto|A|B|C: glass level of the live panels where the conversation with Fogar is drawn on the TV; auto picks it by how smooth the TV runs, A full, B light, C opaque).',
      shape: { op: z.enum(['show', 'get', 'set']), cfg: any().optional() },
      run: ({ op, cfg }, io) => io.cmd({ t: 'idle', op, cfg }),
    },
    {
      // crea un acceso de administrador a la tele: por el gateway, nivel manage (solo un admin en su privada)
      name: 'tv_admin_link',
      description: 'Create a one-time admin link for the TV remote (expires in 10 minutes). Opening it on a phone (or typing the code in the remote: ' +
        '"Tengo un código de administrador") makes that device an admin with its own revocable token, without ever exposing the master token. ' +
        'Only give it to the owner, never to guests.',
      shape: {}, run: (a, io) => io.cmd({ t: 'adminlink' }),
      text: j => `Link (one use, expires in ${j.minutes} min): ${j.url}\nCode: ${j.code}`,
    },
    {
      name: 'tv_events', description: 'Read events sent from the stage page (ticked tasks, slide changes, custom tv.emit). Pass the last value as `since` to get only new ones.',
      shape: { since: z.number().int().optional() },
      run: ({ since }, io) => io.events(since || 0),
    },
  ];
  return tools;
}

module.exports = { defineTools, NETFLIX_PERSONAL };

# Fogar TV habla el protocolo 5 del gateway

Fecha: 2026-11-30 · Repo: `fogar-tv` (`main` = `5493a71`) · Gateway en green-house: 5.1.0

## Intención y por qué

El Fogar Gateway 5.x ya corre en green-house y es al que la tele tiene que hablar. Hoy no puede: el cliente de la tele
(`remote/src/gateway/`) habla el protocolo 4.0 y el gateway lo rechaza. Además la 5.0 cambia **cómo se conecta un aparato y
qué conexión usa para cada cosa** (WebSocket para la voz, `/events` para el texto y los avisos), y la tele aún no usa lo
nuevo: hoy **ignora** los avisos del agente (`talk.js`: «un push del Gateway: se ignora») y el WebSocket de conversación se
cierra solo a los 5 min sin actividad, así que nunca podría recibirlos.

Lo que Sito pidió, con sus palabras: adaptarse al protocolo 5 y ser capaces de hablar con él, sobre todo porque cambia el
modo de conectar y el tipo de conexión para eventos, voz y demás. Entre el protocolo mínimo y el protocolo mínimo más
`/events`, eligió lo segundo. Antes pidió que, en la misma máquina, la tele se empareje con el gateway sin que una persona
haga el paso.

## Objetivos

1. La tele vuelve a hablar con el gateway 5.1.0: se empareja, abre sesión de voz y conversa como antes.
2. La tele mantiene una conexión `/events` siempre abierta y es capaz de ser el **aparato de avisos del hogar**: muestra y
   dice en voz alta los avisos (pushes) del agente.
3. En la misma máquina que el gateway, la tele se empareja sola al arrancar (sin pulsar nada en el mando).
4. La conexión es robusta: reanuda sin perder eventos, se recupera de reinicios del gateway y distingue «no responde»,
   «clave retirada», «permiso que falta» y «protocolo incompatible».
5. **Ningún aviso se pierde sin que lo sepas.** Si un aviso del agente llega y no se pudo ver (la tele está en TDT o en
   otra fuente donde Fogar TV no está delante, o la tele está apagada), la tele y el mando lo guardan y enseñan un
   **indicador sin palabras** (un icono que llama la atención sin molestar) de «tienes un aviso de Fogar sin ver».

## No objetivos

- Soportar el protocolo 4.x (corte seco: el gateway instalado es 5.1.0 y su `/ws/stream` solo acepta `protocol: 5`).
- Volver a decir en voz alta un aviso que ya pasó: lo perdido se enseña como texto, no se reproduce.
- Mover la voz del mando a `/speech/dictation` + `speak: true`. El WebSocket sigue siendo la vía de la voz continua.
- Arreglar el ADB de la tele (autorización perdida el 28-nov). Es un problema aparte, de la tele.
- Cambiar nada en el gateway.
- Login con cuenta (`/auth/login`): la tele es del hogar y se empareja.

## Anti-objetivos (fallaría aunque funcione)

- Que un aviso se oiga o se pinte **dos veces**, o que el turno propio salga duplicado por WebSocket y por `/events`.
- Que la clave (`token`) llegue al mando, a un log o a un mensaje de error.
- Que la tele se empareje sola con un gateway que no sea el de esta máquina (nada de buscar por la tailnet sin que lo pida
  un admin).
- Que un aviso de voz tape a Netflix, a Spotify o al reposo sin pasar por las reglas de volumen/foco que ya existen.

## Restricciones (comprobadas)

- El cliente actual: `client.js` (WebSocket 4.0), `link.js` (estado y clave), `pair.js` (canje y `jota-gw`→`fogar-gw`),
  `discover.js` (solo `http://` en la tailnet), `features/gateway.js` (órdenes del mando), `features/talk.js` (turnos).
- Rompe en la 5.0: handshake con `protocol: 5` y la credencial en `token` (si no, cierre 4003); `/pair` devuelve `token` y
  `scopes` (no `client_key`); cierre nuevo 4011 (falta `conversations:write`); 4102 retirado.
- No cambia: `/.well-known/fogar-gateway`, `127.0.0.1:8004` en HTTP, los frames de audio por WebSocket (`0xA1` + `turn_seq`
  + PCM16 24 kHz), cierres 4010/4200 (clave) y 4020 (agente).
- Con HTTPS activo en el 8004 por la tailnet, el `http://` plano de la tailnet responde 400: hay que probar `https://`
  primero. En loopback sigue siendo HTTP.
- `/events`: SSE por aparato; cada stream dura ~25 s y hay que reanudar con `Last-Event-ID`; `retry: 1000`; si el hueco es
  largo llega `resync` y hay que volver a pedir `GET /conversations/{id}`. Se lee con `fetch`, no con `EventSource` (no
  manda `Authorization`). Primer evento `ready`; el cliente espera `ready` antes de su primer `POST`. `/events?audio=1`
  entrega los avisos con voz como eventos `audio` (PCM16 LE mono 24 kHz en base64, sin `id`, no se reenvían al reanudar).
- El audio de un aviso suena **solo** en el dispositivo de avisos de la conversación, y ese dispositivo lo fija un
  administrador del hogar en el gateway. Sin dispositivo de avisos no suena en ningún sitio.
- Por `/events` no hay `turn_seq`: el `turn_id` es el del canal, distinto del `t-{n}` del WebSocket.
- `fogar-gw pair` admite `--scope` (por defecto `conversations:write`) y `--no-wait`; el CLI corre con el usuario de la
  tele y entra con el token de la máquina, que nunca pasa por J-Screen.

## Enfoques

- **A. Portar solo el protocolo.** Handshake, `token`, permisos y emparejado local. Poco código; la tele vuelve a hablar.
  Sigue sin recibir avisos ni ver lo de otros aparatos.
- **B. Portar y añadir `/events` (elegido).** A, más un cliente SSE siempre abierto con `?audio=1` y su tratamiento de los
  avisos en la tele. La voz del mando se queda en `/ws/stream`. Cuesta más y obliga a mantener y reanudar una conexión.
- **C. Todo por HTTP.** Dictado por `/speech/dictation`, respuesta con `speak: true` por `/events` y fuera `/ws/stream`.
  Una sola conexión viva, pero reescribe el flujo de voz de `talk.js` (parciales, fin de turno, audio) y gana poco hoy.
  Queda como paso futuro, sin cerrar la puerta.

Sito eligió B el 2026-11-30.

## Diseño (lo que está decidido)

1. **Protocolo en `client.js`.** Handshake con `protocol: 5` y `token`; resto igual. El cierre 4011 se trata como `refused`
   (la clave sigue valiendo, falta el permiso); 4003 como un estado propio «protocolo incompatible» (no se reintenta);
   1012 (reinicio del gateway) y 1000 (inactividad) no son fallos y no cambian el estado.
2. **Canje y emparejado (`pair.js`).** `redeem` pide `scopes: ['conversations:write']`, lee `token` y `scopes`, y valida
   que haya `token`. `localCode` ya llama a `fogar-gw` y pasa a pedir `--scope conversations:write`.
3. **Emparejado automático en local.** Al arrancar, si la tele no tiene clave (ni `TV_GATEWAY_KEY`) y hay un Fogar en
   `127.0.0.1:8004`, pide el código con `fogar-gw pair … --no-wait`, lo canjea y guarda la clave: sin acción de una persona.
   Solo en este equipo. Sin gateway local, o con clave guardada, no hace nada. Queda en el log («emparejada con el gateway
   de este equipo») y el mando sigue pudiendo olvidar y emparejar a mano. Esto invierte la regla anterior del código
   («siempre a petición de un admin») por petición expresa de Sito.
4. **Cliente de eventos (`events.js`, nuevo).** Una conexión por aparato, abierta mientras el estado sea `ok` o `checking`
   con clave, cerrada al olvidar. `GET /events?audio=1` con `Authorization: Bearer <token>` por `fetch`; analiza SSE;
   guarda el último `id`; al caerse el stream (cada ~25 s o por un corte) reabre con `Last-Event-ID` tras ~1 s; ante
   `resync` vuelve a pedir el estado de la conversación que esté mostrando; ante `401` marca `revoked` como el WebSocket;
   ante red caída reintenta con espera creciente con tope. No se usa nada antes de `ready`.
5. **`link.js` es el dueño de las dos conexiones.** Un solo estado (`checking`, `unpaired`, `ok`, `unreachable`, `refused`,
   `revoked`, más el nuevo incompatible), una sola clave. Los oyentes de `talk.js` reciben los eventos de ambas conexiones
   ya normalizados al mismo vocabulario. **Quién manda en el estado** (decisión del diseñador): el estado lo gobierna el
   WebSocket (`ok`, `unreachable`, `refused`, `incompatible`). `/events` se abre siempre que haya clave y el estado no sea
   `unpaired`, `revoked` ni `incompatible`, **también en `unreachable` y `refused`**, para que no haya un círculo (la
   conexión que se recupera no se cierra por el fallo). Sus fallos de red o 5xx solo se reintentan y se anotan en un
   indicador propio (`events: 'ok' | 'reconectando'`) que enseñan `doctor.sh` y el mando; **no** cambian el estado. Un
   `401` en `/events` sí pasa a `revoked` (la clave es la misma que la del WebSocket: «retirarlo o rotar su clave lo corta,
   y al reconectar recibe 401»). Un `403 missing_scope` en `/events` pasa a `refused`.
6. **Sin duplicados.** Los turnos propios (los que inicia la tele por el mando) llegan por el WebSocket. `by.self` y
   `from.self` valen «este mismo aparato» (se deciden por el aparato, no por la conexión), así que un turno que inició la
   tele por WebSocket llega a `/events` con `self: true` y se descarta. El `turn_id` de `/events` (el del canal) no es el
   `t-{n}` del WebSocket: no se cruzan, solo se usa `self`. Los eventos `message` (eco de un mensaje, con su `state`) son
   un tipo aparte de `turn_start` y no se pintan. De `/events` se usan: los turnos con `origin: "push"` (`by: null`) y los
   turnos con `self: false` de otros aparatos **en la conversación de la sesión de voz de la tele** (la de `ready`) si
   hay una sesión abierta.
7. **Qué hace la tele con un aviso.** Pinta la tarjeta del agente con el texto (la misma que ya pinta un turno del
   agente) y reproduce su audio por el mismo camino que el audio del turno propio (`pw-cat`, volumen de Spotify, silencio
   del reposo). Un aviso que llega con un turno propio abierto espera detrás (el gateway ya lo ordena así). Los turnos de
   otros aparatos se muestran solo como texto, sin audio (decisión del diseñador: es fácil de quitar si estorba). **Cuándo
   se calla el aviso** (viendo Netflix, de noche) está pendiente de Sito (ver el final); mientras no lo decida, el diseño
   asume la propuesta de allí.
8. **Descubrimiento.** En la tailnet prueba `https://` primero y `http://` después, y el WebSocket va por `wss://` cuando el
   gateway respondió por HTTPS. En loopback sigue HTTP/`ws://`.
9. **Alta como aparato de avisos.** La tele no puede designarse sola: un administrador del hogar la fija como dispositivo
   de avisos en el gateway (panel web o CLI). `doctor.sh` y el aviso del mando dicen si la tele está emparejada, si
   `/events` está abierto y que falta ese paso si procede. (No se verifica aquí cómo se hace en el panel: lo comprueba quien
   construya.)
10. **Pruebas.** El gateway falso de las pruebas pasa al protocolo 5 y gana un `/events` simulado. Cobertura mínima: el
    analizador SSE (trozos partidos, comentarios, `retry`, `id`), reanudación y `resync`, el descarte de duplicados, el
    emparejado automático (con y sin gateway local, con clave guardada), el canje con `token`, cada código de cierre, y un
    aviso de punta a punta (tarjeta + audio). `npm run verify` y los e2e de «Hazlo tú» siguen en verde.
11. **Documentación.** `README.md`, `docs/arquitectura.md` y `docs/como-se-hace.md` explican las dos conexiones y qué hace
    cada una; nombres `fogar-gw`/`/.well-known/fogar-gateway`.

12. **Avisos sin ver (indicador).** Lo pidió Sito el 2026-11-30: con la tele en TDT (la tele normal) Fogar TV no puede
    actuar sobre esa interfaz, así que el aviso se quedaría en Fogar TV y se perdería.
    - **Qué cuenta como «sin ver»** (decisión del diseñador): un aviso (`origin: "push"`) que llega cuando Fogar TV **no
      está delante** (fuente TDT o la entrada de la tele que no es la de Fogar TV, modo Tele, tele apagada), o que llega sin
      poder pintarse la tarjeta. Un aviso que sí se pintó en pantalla y quedó visible el tiempo mínimo de lectura cuenta
      como visto, aunque no haya sonado (noche o vídeo en marcha). Los turnos de otros aparatos (punto 7) no cuentan.
    - **Qué se guarda:** los últimos 5 avisos perdidos, con su texto y la hora de llegada, en el directorio de estado de la
      tele (como `idle.json`), para que un reinicio del servidor no los pierda. Caducan a las 24 h.
    - **Dónde se ve el indicador:** en la tele, un icono discreto en una esquina del reposo y de la pantalla de inicio de
      Fogar TV, que aparece **al volver** a Fogar TV si hay avisos sin ver (no se reproduce voz de un aviso viejo); en el
      mando, el mismo indicador en el acceso al agente. Sin texto ni números en el icono; con más de uno, igual. Aspecto y
      animación sutiles, en el lenguaje visual de Fogar (hueso, línea viva), y respetando movimiento reducido.
    - **Cómo se quita:** al verlos. Tocar el icono en el mando abre la lista de avisos perdidos (texto y hora) y los marca
      vistos; en la tele se marcan vistos cuando se han enseñado en pantalla el tiempo mínimo de lectura. También se puede
      descartar desde el mando.
    - **Sin duplicados con el punto 7:** un aviso que sí se pintó con éxito no entra en la lista.

## Contrato de `/events` que usa la tele (del protocolo 5.1, §5, §10, §14 y §16)

- Cada evento es una línea `data:` con un JSON y un `id:` numérico creciente; el JSON es el del WebSocket más `conversation`
  en todos. Tipos que importan: `ready` (primero, sin `id` al reanudar), `resync`, `message` (eco, con `state`), `turn_start`
  (`turn_id`, `conversation`, `origin: "user"|"push"`, `by: {device_id, name, self}|null`), `token` (`turn_id`, `text`),
  `tool_call`, `turn_progress`, `error` (`code: TURN_ERROR`) y `turn_end` (`reason`). Un cliente **ignora** lo que no conoce.
- `audio`: `{"type":"audio","turn_id","conversation","data": "<PCM16 LE mono 24 kHz en base64>"}`, a ritmo de
  reproducción, mezclado con los `token` del mismo turno y **siempre antes de su `turn_end`**; no hay otro marcador de
  fin. Sin `id`: un corte pierde audio, nunca texto. Se casa con la tarjeta por `turn_id`.
- Permisos: `conversations:write` incluye `conversations:read`, que es lo que pide `/events`. Sin permiso, HTTP
  `403 {"detail":"missing_scope"}`.
- `/events` es **por aparato**, no por conversación: lleva todas las que el aparato puede ver y sus avisos. No depende de
  que la tele tenga abierto el WebSocket. El texto de un aviso llega aunque no haya nadie «viéndolo»; su audio suena en
  el dispositivo de avisos de esa conversación, con `?audio=1`.
- `resync`: la tele solo vuelve a pedir `GET /conversations/{id}` de la conversación que tenga ahora una tarjeta en
  pantalla (descartando eventos con `id ≤ as_of`); si no hay ninguna, no pide nada.
- Emparejado local: `fogar-gw pair … --no-wait` solo abre el código y lo imprime (no espera a nadie ni pide aprobación);
  el canje lo hace la tele a continuación con `POST /pair`. `fogar-gw` está en `~/.local/bin`, que ya va en el `PATH` de la
  unidad `fogar-tv.service`, y la unidad corre con el mismo usuario que el gateway, así que lee el token de la máquina.
  Si el CLI falta o falla, el fallback es silencioso en el arranque (una línea de log) y el mando sigue enseñando
  «sin emparejar».

## Entorno y pruebas

- El gateway y la tele viven en la misma máquina (green-house): `127.0.0.1:8004` es el gateway de producción 5.1.0.
- Las pruebas automáticas usan un gateway falso en protocolo 5 con un `/events` simulado, escrito a partir de este
  contrato. Antes de dar por bueno el trabajo se prueba contra un **gateway 5.1.0 de prueba** (otro `FOGAR_GATEWAY_HOME` y
  otro puerto, nunca el de producción), con la tele de prueba fijada como dispositivo de avisos.

## Lo que queda al constructor

Estructura de ficheros y nombres, tiempos de espera y topes de reintento, cómo se llama el estado de protocolo
incompatible y cómo se ve en el mando, el aspecto exacto de la tarjeta de aviso, y el orden de las tareas.

## Cuándo se calla un aviso (aprobado por Sito el 2026-11-30)

| Situación | Qué hace el aviso |
|---|---|
| Netflix o vídeo en marcha | Solo tarjeta, sin voz |
| Tele en modo Tele (HDMI) o en TDT | Fogar TV no está delante: no se pinta nada, el aviso va a «sin ver» (punto 12) |
| Spotify sonando | Baja la música y habla |
| En reposo | Habla |
| De 23:00 a 8:00 (configurable) | Nunca habla, solo tarjeta |

## Pendiente de Sito, fuera del código (lo hará al llegar a casa, al probar la tele)

- Fijar la tele como dispositivo de avisos del hogar en el gateway.
- Reautorizar ADB en la tele (aparte de este trabajo).

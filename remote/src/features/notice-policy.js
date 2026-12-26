'use strict';
// @ts-check
// Política de avisos: función pura que decide qué hace la tele con un aviso del agente.
// Sin red ni estado: quien la llama (el servidor) le pasa una foto de la situación.

/**
 * ¿Está la hora dentro de la noche? La ventana cruza la medianoche cuando from > to (23-8 = 23:00 a 07:59).
 * Sin ventana (null) o vacía (from === to) nunca es de noche.
 * @param {number} hour 0-23 @param {{ from: number, to: number } | null | undefined} night
 */
function isNight(hour, night) {
  if (!night || night.from === night.to) return false;
  return night.from < night.to ? hour >= night.from && hour < night.to : hour >= night.from || hour < night.to;
}

/**
 * Qué hacer con un aviso. Orden de reglas (parte del contrato):
 *   0. con Chrome (la pantalla) caído (screen: false) → 'miss' (no se puede pintar; también sin ADB);
 *   1. con la tele controlada por ADB (known) y apagada, o con otra cosa delante (TDT, HDMI, launcher),
 *      o con la lectura fallida (null) → 'miss' (se anota como perdido; no se pinta ni se habla a ciegas);
 *      un temporizador que toca sonar aquí (timer) habla siempre a partir de esta regla: alguien lo pidió (decisión de Sito, 2026-12-26);
 *   2. de noche → 'card' (solo tarjeta, sin voz);
 *   3. vídeo sonando en Fogar TV → 'card';
 *   4. Spotify sonando → 'speak-duck' (habla bajando la música);
 *   5. si no → 'speak'.
 * Sin ADB (known: false) se da por hecho que Fogar TV está delante. Sin `screen` (undefined) se da por hecho que Chrome está.
 * @param {{ known: boolean, power: 'on'|'off'|null, src: 'fogar'|'tv'|null, media: number, music: boolean,
 *   hour: number, night: { from: number, to: number } | null, screen?: boolean, timer?: boolean }} s
 * @returns {'miss'|'card'|'speak'|'speak-duck'}
 */
function noticePolicy({ known, power, src, media, music, hour, night, screen, timer }) {
  if (screen === false) return 'miss';
  if (known && (power !== 'on' || src !== 'fogar')) return 'miss';
  if (timer) return music ? 'speak-duck' : 'speak';
  if (isNight(hour, night)) return 'card';
  if (media === 1) return 'card';
  if (music) return 'speak-duck';
  return 'speak';
}

module.exports = { noticePolicy };

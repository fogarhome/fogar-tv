'use strict';
// @ts-check
// Política de avisos: cuándo habla, solo enseña o se pierde un aviso (tabla aprobada en la spec de protocolo 5).
const test = require('node:test');
const assert = require('node:assert/strict');
const { noticePolicy } = require('../../remote/src/features/notice-policy');

const NIGHT = { from: 23, to: 8 };
/** Fogar TV delante, en reposo, de día. */
const base = { known: true, power: 'on', src: 'fogar', media: 0, music: false, hour: 15, night: NIGHT };

const rows = [
  ['reposo → habla', {}, 'speak'],
  ['Netflix/vídeo en Fogar TV → solo tarjeta', { media: 1 }, 'card'],
  ['vídeo desconocido (-1) → habla', { media: -1 }, 'speak'],
  ['Spotify → habla bajando la música', { music: true }, 'speak-duck'],
  ['vídeo y música → tarjeta', { media: 1, music: true }, 'card'],
  ['TDT / HDMI «Tele» → se pierde', { src: 'tv' }, 'miss'],
  ['tele apagada → se pierde', { power: 'off' }, 'miss'],
  ['con ADB y power null (lectura fallida) → se pierde', { power: null }, 'miss'],
  ['con ADB y src null (lectura fallida) → se pierde', { src: null }, 'miss'],
  ['apagada gana a la noche', { power: 'off', hour: 2 }, 'miss'],
  ['otra fuente gana a la noche', { src: 'tv', hour: 2 }, 'miss'],
  ['23:30 → tarjeta', { hour: 23 }, 'card'],
  ['07:59 → tarjeta', { hour: 7 }, 'card'],
  ['08:00 no es de noche → habla', { hour: 8 }, 'speak'],
  ['22:xx no es de noche → habla', { hour: 22 }, 'speak'],
  ['medianoche → tarjeta', { hour: 0 }, 'card'],
  ['noche gana a la música', { hour: 2, music: true }, 'card'],
  ['sin ADB se da por hecho Fogar TV delante', { known: false, power: null, src: null }, 'speak'],
  ['sin ADB y de noche → tarjeta', { known: false, power: null, src: null, hour: 1 }, 'card'],
  ['sin ADB con vídeo → tarjeta', { known: false, power: null, src: null, media: 1 }, 'card'],
  ['sin ADB con música → habla bajando', { known: false, power: null, src: null, music: true }, 'speak-duck'],
  ['night null (off) nunca es de noche', { night: null, hour: 2 }, 'speak'],
  ['night { 0, 0 } nunca es de noche', { night: { from: 0, to: 0 }, hour: 0 }, 'speak'],
  ['ventana sin cruzar medianoche: dentro', { night: { from: 1, to: 5 }, hour: 3 }, 'card'],
  ['ventana sin cruzar: from incluido', { night: { from: 1, to: 5 }, hour: 1 }, 'card'],
  ['ventana sin cruzar: to excluido', { night: { from: 1, to: 5 }, hour: 5 }, 'speak'],
  ['ventana sin cruzar: fuera', { night: { from: 1, to: 5 }, hour: 23 }, 'speak'],
  ['temporizador de noche → habla', { timer: true, hour: 2 }, 'speak'],
  ['temporizador con vídeo → habla', { timer: true, media: 1 }, 'speak'],
  ['temporizador de noche con música → habla bajando', { timer: true, hour: 2, music: true }, 'speak-duck'],
  ['temporizador con la tele apagada → se pierde', { timer: true, power: 'off' }, 'miss'],
  ['Chrome caído (screen false) → se pierde', { screen: false }, 'miss'],
  ['Chrome caído gana a la noche', { screen: false, hour: 2 }, 'miss'],
  ['Chrome caído gana al vídeo', { screen: false, media: 1 }, 'miss'],
  ['Chrome caído gana a la música', { screen: false, music: true }, 'miss'],
  ['Chrome caído también sin ADB', { screen: false, known: false, power: null, src: null }, 'miss'],
  ['screen true → como siempre', { screen: true }, 'speak'],
  ['screen sin dar (undefined) → como siempre', { screen: undefined }, 'speak'],
  ['screen sin dar y de noche → tarjeta', { screen: undefined, hour: 2 }, 'card'],
];

for (const [name, over, want] of rows) {
  test(`noticePolicy: ${name}`, () => {
    assert.equal(noticePolicy(/** @type {any} */ ({ ...base, ...over })), want);
  });
}

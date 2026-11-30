'use strict';
// @ts-check
// Analizador de Server-Sent Events (WHATWG), sin dependencias. Recibe los trozos tal como llegan del `fetch` (Buffer,
// Uint8Array o texto), con los cortes donde sea: a mitad de línea, entre `\r` y `\n` o a mitad de un carácter UTF-8.

/**
 * @typedef {{ id: string | null, event: string, data: string }} SseEvent
 * @param {{ onEvent: (e: SseEvent) => void, onRetry?: (ms: number) => void }} o
 * @returns {{ push: (chunk: Buffer | Uint8Array | string) => void, lastId: () => string | null }}
 */
function createSseParser({ onEvent, onRetry }) {
  // `stream: true` guarda los bytes sueltos de un carácter cortado hasta que llegue el resto.
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  let pending = '';        // línea incompleta (aún sin su fin de línea)
  let atStart = true;      // el BOM solo se ignora al principio del flujo
  let lastId = /** @type {string | null} */ (null);
  let event = '';
  /** @type {string[]} */ let data = [];
  let hasData = false;

  function dispatch() {
    if (hasData) onEvent({ id: lastId, event: event || 'message', data: data.join('\n') });
    event = ''; data = []; hasData = false;
  }

  /** @param {string} l */
  function line(l) {
    if (l === '') return dispatch();
    if (l[0] === ':') return;
    const i = l.indexOf(':');
    const name = i < 0 ? l : l.slice(0, i);
    let value = i < 0 ? '' : l.slice(i + 1);
    if (value[0] === ' ') value = value.slice(1);
    if (name === 'data') { data.push(value); hasData = true; }
    else if (name === 'event') event = value;
    else if (name === 'id') { if (!value.includes('\0')) lastId = value; }
    else if (name === 'retry') { if (/^\d+$/.test(value)) onRetry?.(Number(value)); }
  }

  return {
    push(chunk) {
      let text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
      if (atStart && text) { atStart = false; if (text[0] === '﻿') text = text.slice(1); }
      pending += text;
      let start = 0;
      for (let i = 0; i < pending.length; i++) {
        const c = pending[i];
        if (c !== '\n' && c !== '\r') continue;
        // `\r` al final del búfer: puede ser la mitad de un `\r\n`; se espera al siguiente trozo.
        if (c === '\r' && i === pending.length - 1) break;
        line(pending.slice(start, i));
        if (c === '\r' && pending[i + 1] === '\n') i++;
        start = i + 1;
      }
      pending = pending.slice(start);
    },
    lastId: () => lastId,
  };
}

module.exports = { createSseParser };

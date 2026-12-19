'use strict';

/**
 * Netlog — кольцевой буфер сетевых запросов для страницы zirconium://netlog.
 *
 * Слушает onCompleted / onErrorOccurred (onBeforeRequest занят AdBlock).
 * Хранит последние 2000 записей; страница опрашивает по invoke
 * (никакого спама в renderer'ы).
 */

const { app } = require('electron');

const MAX_ENTRIES = 2000;
let entries = [];
let hooked = new Set();

function hookSession(targetSession) {
  if (hooked.has(targetSession)) return;
  hooked.add(targetSession);

  targetSession.webRequest.onCompleted((details) => {
    push(details, details.statusCode || 0);
  });
  targetSession.webRequest.onErrorOccurred((details) => {
    push(details, details.error || 'failed');
  });
}

function push(details, status) {
  try {
    const url = new URL(details.url);
    if (url.protocol === 'zr:' || url.protocol === 'zirconium:' || url.protocol === 'chrome-extension:') return;
  } catch {
    /* странный URL — всё равно логируем */
  }
  entries.push({
    ts: Date.now(),
    method: details.method || 'GET',
    url: details.url,
    status,
    type: details.resourceType || 'other',
  });
  if (entries.length > MAX_ENTRIES) entries = entries.slice(-MAX_ENTRIES);
}

/** Список записей (новые в конце) для страницы сетевых логов. */
function getEntries() {
  return entries;
}

function clear() {
  entries = [];
}

module.exports = { hookSession, getEntries, clear };

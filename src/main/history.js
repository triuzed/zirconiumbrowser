'use strict';

/**
 * History — история посещений (Ctrl+H).
 *
 * Запись: tab-manager пишет навигации вкладок (только http/https,
 * служебные страницы zirconium:// и zr:// не попадают).
 *
 * Хранение: userData/history.json (до 3000 записей, новые сверху).
 * Страница zirconium://history получает список по invoke и может
 * очистить его целиком.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app } = require('electron');

const LIMIT = 3000;

let file = null;
let items = []; // [{ id, url, title, ts }]

function init() {
  file = path.join(app.getPath('userData'), 'history.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    items = Array.isArray(parsed.items)
      ? parsed.items.filter((x) => x && typeof x.url === 'string')
      : [];
  } catch {
    items = [];
  }
  console.log(`[zirconium] history: ${items.length} записей`);
}

function save() {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, items }, null, 2));
  } catch (err) {
    console.warn(`[zirconium] history: не сохранено: ${err.message}`);
  }
}

/** Записать переход (вызывает tab-manager на did-navigate). */
function record(url, title) {
  if (!/^https?:\/\//i.test(url || '')) return;
  const cleanTitle = String(title || '').slice(0, 200);
  // тот же URL подряд (обновление заголовка) не дублируем
  if (items.length && items[0].url === url) {
    if (cleanTitle && items[0].title !== cleanTitle) {
      items[0].title = cleanTitle;
      save();
    }
    return;
  }
  items.unshift({ id: crypto.randomUUID(), url, title: cleanTitle, ts: Date.now() });
  if (items.length > LIMIT) items = items.slice(0, LIMIT);
  save();
}

/** Список записей (опционально — отфильтрованный по подстроке). */
function list(filter) {
  const needle = String(filter || '').toLowerCase();
  if (!needle) return items.map((x) => ({ ...x }));
  return items
    .filter((x) => x.url.toLowerCase().includes(needle) || (x.title || '').toLowerCase().includes(needle))
    .map((x) => ({ ...x }));
}

function clear() {
  items = [];
  save();
  return { ok: true };
}

module.exports = { init, record, list, clear };

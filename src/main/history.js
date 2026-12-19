'use strict';

/**
 * History — история посещений (Ctrl+H, меню ⋮ → История).
 *
 * Запись: tab-manager пишет навигации вкладок (только http/https,
 * служебные страницы zirconium:// и zr:// не попадают; окна Инкогнито
 * историю не пишут).
 *
 * Хранение: userData/history.json (до 3000 записей, новые сверху).
 * Повторный заход на знакомый URL не дублирует запись: запись
 * поднимается наверх, обновляет заголовок и счётчик visits —
 * на этом держится виджет «Топ сайтов» стартовой страницы.
 *
 * Страница zirconium://history получает список по invoke, может
 * удалить одну запись (id) или очистить историю целиком.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app } = require('electron');

const LIMIT = 3000;

let file = null;
let items = []; // [{ id, url, title, ts, visits }]

function init() {
  file = path.join(app.getPath('userData'), 'history.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    items = Array.isArray(parsed.items)
      ? parsed.items.filter((x) => x && typeof x.url === 'string').map(normalize)
      : [];
  } catch {
    items = [];
  }
  console.log(`[zirconium] history: ${items.length} записей`);
}

function normalize(entry) {
  return {
    id: typeof entry.id === 'string' && entry.id ? entry.id : crypto.randomUUID(),
    url: entry.url,
    title: String(entry.title || '').slice(0, 200),
    ts: Number(entry.ts) || 0,
    visits: Math.max(1, Number(entry.visits) || 1),
  };
}

function save() {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 2, items }, null, 2));
  } catch (err) {
    console.warn(`[zirconium] history: не сохранено: ${err.message}`);
  }
}

/**
 * Записать переход (вызывает tab-manager на did-navigate).
 * Знакомый URL: запись поднимается наверх, заголовок обновляется,
 * счётчик visits растёт — без дублей в списке.
 */
function record(url, title) {
  if (!/^https?:\/\//i.test(url || '')) return;
  const cleanTitle = String(title || '').slice(0, 200);
  const index = items.findIndex((x) => x.url === url);
  if (index >= 0) {
    const [entry] = items.splice(index, 1);
    if (cleanTitle && entry.title !== cleanTitle) entry.title = cleanTitle;
    entry.ts = Date.now();
    entry.visits += 1;
    items.unshift(entry);
    save();
    return;
  }
  items.unshift({ id: crypto.randomUUID(), url, title: cleanTitle, ts: Date.now(), visits: 1 });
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

/** Удалить одну запись по id (крестик в списке истории). */
function remove(id) {
  const before = items.length;
  items = items.filter((x) => x.id !== id);
  const changed = items.length !== before;
  if (changed) save();
  return { ok: changed };
}

function clear() {
  items = [];
  save();
  return { ok: true };
}

/**
 * Топ сайтов для виджета стартовой страницы: домены по числу визитов.
 * Возвращает [{ host, url, title, count }] — url/title последнего визита.
 */
function topSites(limit = 8) {
  const byHost = new Map();
  for (const item of items) {
    let host = '';
    try {
      host = new URL(item.url).hostname.replace(/^www\./, '');
    } catch {
      continue;
    }
    if (!host) continue;
    const entry = byHost.get(host);
    if (entry) {
      entry.count += item.visits || 1;
      if (item.ts > entry.ts) {
        entry.ts = item.ts;
        entry.url = item.url;
        entry.title = item.title;
      }
    } else {
      byHost.set(host, {
        host,
        url: item.url,
        title: item.title,
        ts: item.ts,
        count: item.visits || 1,
      });
    }
  }
  return [...byHost.values()]
    .sort((a, b) => b.count - a.count || b.ts - a.ts)
    .slice(0, limit)
    .map(({ host, url, title, count }) => ({ host, url, title, count }));
}

module.exports = { init, record, list, remove, clear, topSites };

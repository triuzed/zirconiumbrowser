'use strict';

/**
 * QuickLinks — редактируемые быстрые ссылки стартовой страницы.
 *
 * Хранение: userData/quick-links.json
 *   [{ id, title, url, addedAt }]
 *
 * Стартовая страница получает список по invoke (zr:quicklinks-list) и
 * управляет им: добавление/изменение/удаление (zr:quicklinks-save /
 * zr:quicklinks-delete). Фавиконки страница грузит сама через сервис
 * Google s2 (запасной вариант — встроенный SVG-глобус).
 *
 * Значения по умолчанию выдаются при первом запуске (пустом файле).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app } = require('electron');

const LIMIT = 100;

const DEFAULT_LINKS = [
  { title: 'YouTube', url: 'https://www.youtube.com' },
  { title: 'GitHub', url: 'https://github.com' },
  { title: 'Wikipedia', url: 'https://www.wikipedia.org' },
  { title: 'Telegram', url: 'https://web.telegram.org' },
  { title: 'Twitch', url: 'https://www.twitch.tv' },
  { title: 'Reddit', url: 'https://www.reddit.com' },
];

let file = null;
let links = [];

const isHttpUrl = (s) => typeof s === 'string' && /^https?:\/\/[^\s]+$/i.test(s);

function init() {
  file = path.join(app.getPath('userData'), 'quick-links.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    links = Array.isArray(parsed.items)
      ? parsed.items.filter((x) => x && isHttpUrl(x.url)).map(withId)
      : [];
  } catch {
    links = [];
  }
  if (!links.length) {
    links = DEFAULT_LINKS.map(withId);
    save();
  }
  console.log(`[zirconium] quick links: ${links.length}`);
}

function withId(link) {
  return {
    id: typeof link.id === 'string' && link.id ? link.id : crypto.randomUUID(),
    title: String(link.title || link.url).slice(0, 80),
    url: link.url,
    addedAt: Number(link.addedAt) || Date.now(),
  };
}

function save() {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, items: links }, null, 2));
  } catch (err) {
    console.warn(`[zirconium] quick links: не сохранено: ${err.message}`);
  }
}

function list() {
  return links.map((x) => ({ ...x }));
}

/** Добавить или обновить (id совпадает) ссылку. Возвращает запись. */
function upsert(data) {
  const url = String(data && data.url ? data.url : '').trim();
  if (!isHttpUrl(url)) return { ok: false, error: 'invalid url' };
  let title = String(data.title || '').trim().slice(0, 80);
  if (!title) {
    try {
      title = new URL(url).hostname.replace(/^www\./, '');
    } catch {
      title = url;
    }
  }
  const existing = data.id ? links.find((x) => x.id === data.id) : null;
  if (existing) {
    existing.title = title;
    existing.url = url;
    save();
    return { ok: true, link: { ...existing } };
  }
  if (links.length >= LIMIT) return { ok: false, error: 'limit' };
  const link = withId({ title, url, addedAt: Date.now() });
  links.push(link);
  save();
  return { ok: true, link: { ...link } };
}

function remove(id) {
  const before = links.length;
  links = links.filter((x) => x.id !== id);
  const changed = links.length !== before;
  if (changed) save();
  return { ok: changed };
}

module.exports = { init, list, upsert, remove };

'use strict';

/**
 * Bookmarks — закладки браузера с сохранением в JSON (userData/bookmarks.json).
 * Один общий список для всех окон (в т.ч. Инкогнито — как в больших браузерах).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app } = require('electron');
const wm = require('./window-manager');

let file = null;
let items = [];

function init() {
  file = path.join(app.getPath('userData'), 'bookmarks.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    items = Array.isArray(parsed.items)
      ? parsed.items.filter((x) => x && typeof x.url === 'string' && typeof x.id === 'string')
      : [];
  } catch {
    items = [];
  }
  console.log(`[zirconium] закладки: ${items.length} загружено (${file})`);
}

function save() {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, items }, null, 2));
  } catch (err) {
    console.warn(`[zirconium] не удалось сохранить закладки: ${err.message}`);
  }
}

function broadcast() {
  wm.sendToAllWindows('zr:bookmarks', { items });
}

function getAll() {
  return items;
}

function has(url) {
  return items.some((b) => b.url === url);
}

function getById(id) {
  return items.find((b) => b.id === id) || null;
}

/** Добавить закладку; дубликаты по URL не создаются. */
function add({ url, title, favicon }) {
  if (!url || has(url)) return null;
  const item = {
    id: crypto.randomUUID(),
    url,
    title: title || url,
    favicon: favicon || null,
    addedAt: Date.now(),
  };
  items.push(item);
  save();
  broadcast();
  return item;
}

function removeByUrl(url) {
  const before = items.length;
  items = items.filter((b) => b.url !== url);
  if (items.length !== before) {
    save();
    broadcast();
  }
}

function removeById(id) {
  const before = items.length;
  items = items.filter((b) => b.id !== id);
  if (items.length !== before) {
    save();
    broadcast();
  }
}

module.exports = { init, getAll, has, getById, add, removeByUrl, removeById };

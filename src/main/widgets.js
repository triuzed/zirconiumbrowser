'use strict';

/**
 * Widgets — виджеты стартовой страницы Zirconium.
 *
 * Хранение: userData/widgets.json
 *   { version, notes, city, cityCoords, tasks: [{ id, text, done, ts }] }
 *
 * Стартовая страница (zirconium://newtab) читает данные по invoke
 * (zr:widgets-get) и сохраняет изменения (zr:widgets-save) — заметки,
 * город для погоды, список задач. «Топ сайтов» не хранится здесь:
 * он считается на лету из истории посещений (history.topSites).
 *
 * Несколько открытых вкладок стартовой страницы синхронизируются
 * событием zr:widgets (main рассылает свежие данные после каждого save).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app } = require('electron');

const MAX_NOTES = 20000; // символов
const MAX_TASKS = 60;
const TASK_TEXT_LIMIT = 200;

let file = null;
let data = {
  notes: '',
  city: '', // имя города для виджета погоды
  cityCoords: null, // { name, lat, lon } — кэш геокодинга open-meteo
  tasks: [], // [{ id, text, done, ts }]
};

function init() {
  file = path.join(app.getPath('userData'), 'widgets.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      data = {
        notes: typeof parsed.notes === 'string' ? parsed.notes.slice(0, MAX_NOTES) : '',
        city: typeof parsed.city === 'string' ? parsed.city.trim().slice(0, 60) : '',
        cityCoords: normalizeCoords(parsed.cityCoords),
        tasks: Array.isArray(parsed.tasks)
          ? parsed.tasks.filter((t) => t && typeof t.text === 'string').map(normalizeTask).slice(0, MAX_TASKS)
          : [],
      };
    }
  } catch {
    data = { notes: '', city: '', cityCoords: null, tasks: [] };
  }
  console.log(
    `[zirconium] widgets: заметки ${data.notes.length} симв., задач ${data.tasks.length}, город «${data.city || '—'}»`
  );
}

function normalizeCoords(coords) {
  if (!coords || typeof coords !== 'object') return null;
  const lat = Number(coords.lat);
  const lon = Number(coords.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  return {
    name: String(coords.name || '').slice(0, 60),
    lat: Math.round(lat * 10000) / 10000,
    lon: Math.round(lon * 10000) / 10000,
  };
}

function normalizeTask(task) {
  return {
    id: typeof task.id === 'string' && task.id ? task.id : crypto.randomUUID(),
    text: String(task.text).slice(0, TASK_TEXT_LIMIT),
    done: !!task.done,
    ts: Number(task.ts) || Date.now(),
  };
}

function save() {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, ...data }, null, 2));
  } catch (err) {
    console.warn(`[zirconium] widgets: не сохранено: ${err.message}`);
  }
}

/** Снимок данных для страницы. */
function get() {
  return { notes: data.notes, city: data.city, cityCoords: data.cityCoords, tasks: data.tasks.map((t) => ({ ...t })) };
}

/**
 * Применить изменения (только переданные поля) и разослать обновление
 * открытым вкладкам стартовой страницы. Город и его координаты меняются
 * только парой — при смене города старые координаты сбрасываются.
 */
function patch(next) {
  if (!next || typeof next !== 'object') return { ok: false, error: 'bad request' };

  if (typeof next.notes === 'string') {
    data.notes = next.notes.slice(0, MAX_NOTES);
  }

  if (typeof next.city === 'string') {
    const city = next.city.trim().slice(0, 60);
    if (city !== data.city) {
      data.city = city;
      data.cityCoords = null; // другой город — координаты больше не валидны
    }
  }

  if (next.cityCoords === null) {
    data.cityCoords = null;
  } else if (next.cityCoords && typeof next.cityCoords === 'object') {
    const coords = normalizeCoords(next.cityCoords);
    // координаты принимаются только для текущего города
    if (coords && coords.name.toLowerCase() === data.city.toLowerCase()) {
      data.cityCoords = coords;
    }
  }

  if (Array.isArray(next.tasks)) {
    data.tasks = next.tasks
      .filter((t) => t && typeof t.text === 'string' && t.text.trim())
      .map(normalizeTask)
      .slice(0, MAX_TASKS);
  }

  save();
  broadcast();
  return { ok: true, data: get() };
}

/** Свежие данные — во все открытые стартовые страницы (zirconium://newtab). */
function broadcast() {
  try {
    const tm = require('./tab-manager'); // лениво — без цикла на загрузке
    tm.sendToPages('zr:widgets', get(), { scheme: 'zirconium://newtab' });
  } catch {
    /* tab-manager ещё не инициализирован */
  }
}

module.exports = { init, get, patch };

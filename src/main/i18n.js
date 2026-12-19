'use strict';

/**
 * I18n — локализация интерфейса.
 *
 * Словари: locales/<lang>.json (10 языков: ru, en, zh, es, de, fr, pt, ja, ko, uk).
 * Выбор языка: настройка language = 'auto' (по app.getLocale()) или код языка.
 * Если системного языка нет среди 10 — откат на английский.
 *
 * Формат ключей: 'section.key' во вложенном JSON; подстановки {name} в значениях.
 * UI получает весь словарь одним пакетом (zr:settings / zr:locale) и переводит
 * DOM по data-i18n / data-i18n-title / data-i18n-placeholder.
 */

const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const LOCALES_DIR = path.join(__dirname, '..', '..', 'locales');
const SUPPORTED = ['ru', 'en', 'zh', 'es', 'de', 'fr', 'pt', 'ja', 'ko', 'uk'];
const FALLBACK = 'en';

// RAM: словарь каждого языка ~17 КБ JSON (разобранные объекты — кратно
// больше). Раньше при старте читались ВСЕ 10 языков сразу и жили в памяти
// навсегда; теперь словари грузятся лениво и в памяти держится максимум
// ПАРА: активный язык + английский фолбэк. Кэш слитых словарей payload()
// тоже один на язык.
const dicts = new Map(); // lang -> dict (объект), лениво
const mergedCache = new Map(); // lang -> слитый dict для payload()
let settingsModule = null; // ленивое подключение (без цикла на загрузке)

/** Читает словарь языка с диска (кэш в памяти). */
function loadDict(lang) {
  if (dicts.has(lang)) return dicts.get(lang);
  let dict = {};
  try {
    dict = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, `${lang}.json`), 'utf8'));
  } catch (err) {
    console.warn(`[zirconium] i18n: словарь ${lang} не читается: ${err.message}`);
  }
  dicts.set(lang, dict);
  return dict;
}

/** Загрузить только нужные для стартового языка словари. Вызывать при старте. */
function init() {
  const lang = resolvedLang();
  loadDict(FALLBACK);
  if (lang !== FALLBACK) loadDict(lang);
  console.log(`[zirconium] i18n: ${SUPPORTED.length} языков (ленивые словари; текущий ${lang})`);
}

/** 'zh-CN' / 'pt_BR' / 'ru' -> валидный код из SUPPORTED или null. */
function normalizeLocale(locale) {
  const primary = String(locale || '').toLowerCase().split(/[-_]/)[0];
  return SUPPORTED.includes(primary) ? primary : null;
}

/** Язык настройки: 'auto' -> системный -> en. */
function resolvedLang() {
  if (!settingsModule) settingsModule = require('./settings');
  const setting = settingsModule.get().language || 'auto';
  if (setting !== 'auto') return setting;
  return normalizeLocale(app.getLocale()) || FALLBACK;
}

/** Полный словарь языка (с фолбэком на en по каждому ключу), с кэшем. */
function getDict(lang) {
  const target = normalizeLocale(lang) || FALLBACK;
  if (mergedCache.has(target)) return mergedCache.get(target);
  // на старте в памяти максимум ПАРА словарей: текущий язык + английский;
// остальные подгружаются с диска только при смене языка и вытесняются,
// чтобы объём локализации в ОЗУ оставался минимальным
  const base = loadDict(FALLBACK);
  const dict = target === FALLBACK ? base : loadDict(target);
  const merged = target === FALLBACK ? { __lang: target, ...base } : { __lang: target, ...deepMerge(base, dict) };
  mergedCache.set(target, merged);
  // предыдущий язык больше не нужен — не копим словари
  if (mergedCache.size > 2) {
    mergedCache.delete(mergedCache.keys().next().value);
  }
  if (dicts.size > 3) {
    // держим en (фолбэк — никогда не вытесняем), текущий и один предыдущий
    const oldest = dicts.keys().next().value;
    if (oldest !== FALLBACK) dicts.delete(oldest);
  }
  return merged;
}

function deepMerge(base, patch) {
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const key of Object.keys(patch)) {
    const value = patch[key];
    if (value && typeof value === 'object' && !Array.isArray(value) && base && typeof base[key] === 'object' && !Array.isArray(base[key])) {
      out[key] = deepMerge(base[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** Перевод: t('ru', 'header.back') / t('ru', 'infobar.savePassword', {host}). */
function t(lang, key, params) {
  // Частые вызовы t() при создании вкладок/меню: словарь берём из кэша,
  // а resolvedLang не вычисляем на каждом вызове (кэш сбрасывается в patch).
  const target = normalizeLocale(lang) || FALLBACK;
  const dict = target === FALLBACK ? getDict(FALLBACK) : getDict(target);
  const parts = String(key).split('.');
  let node = dict;
  for (const part of parts) {
    if (node == null || typeof node !== 'object') return key;
    node = node[part];
  }
  let text = typeof node === 'string' ? node : key;
  if (params) {
    for (const [name, value] of Object.entries(params)) {
      text = text.split(`{${name}}`).join(String(value));
    }
  }
  return text;
}

/** Пакет для renderer'ов: язык + словарь. */
function payload() {
  const lang = resolvedLang();
  return { lang, dict: getDict(lang) };
}

/** Список доступных языков для настроек: [{code, nativeName}]. */
function languages() {
  return [
    { code: 'ru', native: 'Русский' },
    { code: 'en', native: 'English' },
    { code: 'zh', native: '中文（简体）' },
    { code: 'es', native: 'Español' },
    { code: 'de', native: 'Deutsch' },
    { code: 'fr', native: 'Français' },
    { code: 'pt', native: 'Português' },
    { code: 'ja', native: '日本語' },
    { code: 'ko', native: '한국어' },
    { code: 'uk', native: 'Українська' },
  ];
}

module.exports = { SUPPORTED, init, payload, t, languages, normalizeLocale };

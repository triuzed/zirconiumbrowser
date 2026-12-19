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

const dicts = new Map(); // lang -> dict (объект)
let settingsModule = null; // ленивое подключение (без цикла на загрузке)

/** Загрузка всех словарей. Вызывать один раз при старте. */
function init() {
  for (const lang of SUPPORTED) {
    try {
      dicts.set(lang, JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, `${lang}.json`), 'utf8')));
    } catch (err) {
      console.warn(`[zirconium] i18n: словарь ${lang} не читается: ${err.message}`);
      dicts.set(lang, {});
    }
  }
  console.log(`[zirconium] i18n: ${dicts.size} языков (${SUPPORTED.join(', ')})`);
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

/** Полный словарь языка (с фолбэком на en по каждому ключу). */
function getDict(lang) {
  const target = normalizeLocale(lang) || FALLBACK;
  const base = dicts.get(FALLBACK) || {};
  const dict = dicts.get(target) || {};
  return { __lang: target, ...deepMerge(base, dict) };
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
  const dict = getDict(lang);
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

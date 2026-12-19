/**
 * I18n (renderer) — локализация интерфейса шапки.
 *
 * setLocale({lang, dict}) вызывается при загрузке и при каждом обновлении
 * настроек (смена языка применяется мгновенно, без перезапуска).
 *
 * applyI18n() обходит DOM: data-i18n -> textContent,
 * data-i18n-title -> атрибут title, data-i18n-placeholder -> placeholder.
 * t(key, params) — для динамических строк (кнопки инфопанелей и т.д.).
 */

let lang = 'en';
let dict = {};

const listeners = new Set();

export function setLocale(locale) {
  if (!locale || !locale.dict) return;
  const changed = lang !== locale.lang;
  lang = locale.lang || 'en';
  dict = locale.dict;
  applyI18n();
  if (changed || listeners.size) {
    for (const listener of listeners) listener(lang, dict);
  }
}

export function t(key, params) {
  const parts = key.split('.');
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

export function applyI18n(root = document) {
  root.querySelectorAll('[data-i18n]').forEach((el) => {
    el.textContent = t(el.dataset.i18n);
  });
  root.querySelectorAll('[data-i18n-title]').forEach((el) => {
    el.title = t(el.dataset.i18nTitle);
  });
  root.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
    el.placeholder = t(el.dataset.i18nPlaceholder);
  });
}

/** Подписка на смену языка (перевод динамически построенного DOM). */
export function onLocale(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function currentLang() {
  return lang;
}

'use strict';

/**
 * UserScripts — пользовательские JS-скрипты и CSS-стили по доменам
 * (аналог Tampermonkey + Stylus) + встроенный патч идентичности.
 *
 * Хранение: userData/user-scripts.json
 *   [{ id, name, type: 'js'|'css', domains: ['example.com', '*'],
 *      code, enabled }]
 *
 * «*» в domains — работает на всех сайтах. Домен example.com покрывает
 * поддомены (sub.example.com). Инъекция — после dom-ready вкладки.
 *
 * Встроенный патч идентичности (Windows-Chrome вместо Linux-Electron)
 * выполняется всегда: подменяет navigator.platform и userAgentData,
 * чтобы сайты не распознали подмену User-Agent (см. session-policy).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app } = require('electron');

let file = null;
let scripts = []; // пользовательские
let identity = true; // встроенный патч включён всегда

// Встроенный патч идентичности: Windows-Chrome вместо Linux-Electron.
const IDENTITY_PATCH = `(() => {
  try {
    Object.defineProperty(navigator, 'platform', { get: () => 'Win32' });
    const uad = navigator.userAgentData;
    if (uad) {
      const fullVersion = (navigator.userAgent.match(/Chrome\\/([\\d.]+)/) || [])[1] || '';
      const patched = {
        brands: uad.brands,
        mobile: false,
        platform: 'Windows',
        getHighEntropyValues: (hints) => {
          const full = {
            platform: 'Windows',
            platformVersion: '15.0.0',
            architecture: 'x86',
            bitness: '64',
            model: '',
            uaFullVersion: fullVersion,
            fullVersionList: uad.brands,
          };
          const out = {};
          for (const hint of [].concat(hints || [])) if (hint in full) out[hint] = full[hint];
          return Promise.resolve(out);
        },
      };
      Object.defineProperty(navigator, 'userAgentData', { get: () => patched });
    }
  } catch (e) { /* не ломаем страницу, если сайт слишком строгий */ }
})();`;

function init() {
  file = path.join(app.getPath('userData'), 'user-scripts.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    scripts = Array.isArray(parsed)
      ? parsed.filter(isValid).map((s) => ({ ...s, id: s.id || crypto.randomUUID() }))
      : [];
  } catch {
    scripts = [];
  }
  console.log(`[zirconium] user scripts: ${scripts.length} пользовательских (включая встроенный патч идентичности)`);
}

function isValid(s) {
  return (
    s &&
    typeof s === 'object' &&
    (s.type === 'js' || s.type === 'css') &&
    typeof s.code === 'string' &&
    Array.isArray(s.domains)
  );
}

function save() {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(scripts, null, 2));
  } catch (err) {
    console.warn(`[zirconium] user scripts: не сохранено: ${err.message}`);
  }
}

/** Подходит ли скрипт домену вкладки? */
function matches(script, host) {
  if (!script.enabled) return false;
  return script.domains.some((d) => {
    const domain = String(d).toLowerCase().trim();
    if (!domain) return false;
    if (domain === '*') return true;
    if (domain === 'file://') return host.startsWith('file');
    return host === domain || host.endsWith(`.${domain}`);
  });
}

/** Инъекция в webContents вкладки; вызывается tab-manager'ом на dom-ready. */
function injectInto(wc, url) {
  let host = '';
  try {
    host = new URL(url || wc.getURL()).hostname;
  } catch {
    host = '';
  }

  if (identity) wc.executeJavaScript(IDENTITY_PATCH).catch(() => {});
  for (const script of scripts) {
    if (!matches(script, host)) continue;
    if (script.type === 'js') wc.executeJavaScript(script.code).catch(() => {});
    else wc.insertCSS(script.code).catch(() => {});
  }
}

// ---------- CRUD для редактора (Настройки → Режим разработчика) ----------

function list() {
  return scripts.map((s) => ({ ...s }));
}

function get(id) {
  return scripts.find((s) => s.id === id) || null;
}

function upsert(data) {
  const clean = {
    id: typeof data.id === 'string' && data.id ? data.id : crypto.randomUUID(),
    name: String(data.name || 'Script').slice(0, 120),
    type: data.type === 'css' ? 'css' : 'js',
    domains: (Array.isArray(data.domains) ? data.domains : [])
      .map((d) => String(d).toLowerCase().trim())
      .filter(Boolean)
      .slice(0, 100),
    code: String(data.code || '').slice(0, 512 * 1024),
    enabled: data.enabled !== false,
  };
  if (!clean.domains.length) clean.domains = ['*'];
  const index = scripts.findIndex((s) => s.id === clean.id);
  if (index >= 0) scripts[index] = clean;
  else scripts.push(clean);
  save();
  return clean;
}

function remove(id) {
  const before = scripts.length;
  scripts = scripts.filter((s) => s.id !== id);
  const changed = scripts.length !== before;
  if (changed) save();
  return changed;
}

module.exports = { init, injectInto, list, get, upsert, remove };

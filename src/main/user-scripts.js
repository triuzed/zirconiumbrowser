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
// Закрывает признаки Electron, по которым Google блокирует вход в аккаунт
// («Этот браузер или приложение может быть небезопасным»):
//   1) navigator.platform / userAgentData.platform -> Win32 / Windows;
//   2) userAgentData.brands без «Google Chrome» -> Chrome-набор;
//   3) window.chrome отсутствует в Electron -> добавляем app/runtime/csi/loadTimes;
//   4) navigator.plugins/mimeTypes пустые (в Chrome всегда есть PDF-набор) —
//      главный анти-fingerprint сигнал для Google;
//   5) permissions.query('notifications') не сходится с Notification.permission.
const IDENTITY_PATCH = `(() => {
  try {
    Object.defineProperty(navigator, 'platform', { get: () => 'Win32' });

    // ---- userAgentData: бренды и high-entropy как у настоящего Chrome ----
    const uad = navigator.userAgentData;
    if (uad) {
      const chromeFull = (navigator.userAgent.match(/Chrome\\/([\\d.]+)/) || [])[1] || '131.0.0.0';
      const major = chromeFull.split('.')[0];
      const brands = [
        { brand: 'Google Chrome', version: major },
        { brand: 'Chromium', version: major },
        { brand: 'Not;A=Brand', version: '24' },
      ];
      const fullVersionList = [
        { brand: 'Google Chrome', version: chromeFull },
        { brand: 'Chromium', version: chromeFull },
        { brand: 'Not;A=Brand', version: '24.0.0.0' },
      ];
      const patched = {
        brands,
        mobile: false,
        platform: 'Windows',
        getHighEntropyValues: (hints) => {
          const full = {
            architecture: 'x86',
            bitness: '64',
            model: '',
            platform: 'Windows',
            platformVersion: '15.0.0',
            uaFullVersion: chromeFull,
            fullVersionList,
          };
          const out = {};
          for (const hint of [].concat(hints || [])) if (hint in full) out[hint] = full[hint];
          return Promise.resolve(out);
        },
        toJSON: () => ({ brands, mobile: false, platform: 'Windows' }),
      };
      Object.defineProperty(navigator, 'userAgentData', { get: () => patched });
    }

    // ---- window.chrome: в Chrome есть, в Electron нет ----
    if (!window.chrome) window.chrome = {};
    if (!window.chrome.app) {
      window.chrome.app = {
        isInstalled: false,
        InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
        RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
        getDetails: () => null,
        installState: () => 'not_installed',
      };
    }
    if (!window.chrome.runtime) {
      window.chrome.runtime = {
        connect: () => {},
        sendMessage: () => {},
      };
    }
    if (!window.chrome.csi) {
      window.chrome.csi = () => ({
        startE: Date.now(),
        onloadT: Date.now(),
        pageT: Math.round(performance.now()),
        tran: 15,
      });
    }
    if (!window.chrome.loadTimes) {
      window.chrome.loadTimes = () => {
        const now = performance.now() / 1000;
        return {
          requestTime: now, startLoadTime: now, commitLoadTime: now,
          finishDocumentLoadTime: now, finishLoadTime: now,
          firstPaintTime: now, firstPaintAfterLoadTime: 0,
          navigationType: 'Other', wasFetchedViaSpdy: false,
          wasNpnNegotiated: true, npnNegotiatedProtocol: 'h2',
          wasAlternateProtocolAvailable: false, connectionInfo: 'h2',
        };
      };
    }

    // ---- navigator.plugins / mimeTypes: PDF-набор настоящего Chrome ----
    try {
      if (navigator.plugins.length === 0) {
        const mimeDefs = [
          ['application/pdf', 'pdf', 'Portable Document Format'],
          ['text/pdf', 'pdf', 'Portable Document Format'],
        ];
        const pluginNames = [
          'PDF Viewer', 'Chrome PDF Viewer', 'Chromium PDF Viewer',
          'Microsoft Edge PDF Viewer', 'WebKit built-in PDF',
        ];
        const makeMime = (type, suffixes, description, plugin) => {
          const mime = Object.create(MimeType.prototype);
          Object.defineProperties(mime, {
            type: { get: () => type },
            suffixes: { get: () => suffixes },
            description: { get: () => description },
            enabledPlugin: { get: () => plugin },
          });
          return mime;
        };
        const pluginDefs = pluginNames.map((name) => {
          const plugin = Object.create(Plugin.prototype);
          Object.defineProperties(plugin, {
            name: { get: () => name },
            filename: { get: () => 'internal-pdf-viewer' },
            description: { get: () => 'Portable Document Format' },
            length: { get: () => mimeDefs.length },
          });
          mimeDefs.forEach((d, i) => { plugin[i] = makeMime(d[0], d[1], d[2], plugin); });
          plugin.item = (i) => (i >= 0 && i < mimeDefs.length ? plugin[i] : null);
          plugin.namedItem = (t) => {
            const idx = mimeDefs.findIndex((d) => d[0] === t);
            return idx >= 0 ? plugin[idx] : null;
          };
          return plugin;
        });
        const plugins = Object.create(PluginArray.prototype);
        Object.defineProperties(plugins, {
          length: { get: () => pluginDefs.length },
        });
        pluginDefs.forEach((p, i) => { plugins[i] = p; });
        plugins.item = (i) => (i >= 0 && i < pluginDefs.length ? pluginDefs[i] : null);
        plugins.namedItem = (n) => pluginDefs.find((p) => p.name === n) || null;
        plugins.refresh = () => false;
        Object.defineProperty(navigator, 'plugins', { get: () => plugins });

        const mimes = pluginDefs[0] ? mimeDefs.map((d) => makeMime(d[0], d[1], d[2], pluginDefs[0])) : [];
        const mimeTypeArray = Object.create(MimeTypeArray.prototype);
        Object.defineProperties(mimeTypeArray, {
          length: { get: () => mimes.length },
        });
        mimes.forEach((m, i) => { mimeTypeArray[i] = m; });
        mimeTypeArray.item = (i) => (i >= 0 && i < mimes.length ? mimes[i] : null);
        mimeTypeArray.namedItem = (t) => mimes.find((m) => m.type === t) || null;
        Object.defineProperty(navigator, 'mimeTypes', { get: () => mimeTypeArray });
      }
    } catch (e2) { /* не критично */ }

    // ---- permissions.query: согласуем notifications с Notification.permission ----
    try {
      const origQuery = navigator.permissions && navigator.permissions.query;
      if (origQuery) {
        navigator.permissions.query = (desc) => {
          if (desc && desc.name === 'notifications') {
            let state = 'prompt';
            try { state = Notification.permission; } catch (e3) {}
            return Promise.resolve({ state, onchange: null });
          }
          return origQuery.call(navigator.permissions, desc);
        };
      }
    } catch (e4) { /* не критично */ }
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

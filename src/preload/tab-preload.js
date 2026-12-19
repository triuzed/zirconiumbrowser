'use strict';

/**
 * TabPreload — мост для страниц вкладок.
 *
 * 1. Служебные страницы (zirconium://newtab, zirconium://settings,
 *    zirconium://downloads, zirconium://history, zirconium://netlog):
 *    конфигурация браузера, словарь локализации, менеджеры
 *    паролей/расширений/обновлений/виджетов/загрузок/скриптов
 *    (main проверяет origin отправителя).
 * 2. Любая страница: перехват отправки форм входа
 *    (<input type="password">) и автозаполнение сохранённых паролей;
 *    детект <video> (кнопка PiP в шапке) и перевод активного видео
 *    в «Картинку в картинке» по команде из main.
 *
 * Контекст страницы изолирован (contextIsolation), поэтому DOM читаем
 * прямо из preload-мира: дерево общее, JS-объекты страницы — нет.
 * Значения input ставятся нативным сеттером прототипа + события
 * input/change, чтобы их увидели React/Vue.
 */

const { contextBridge, ipcRenderer, webUtils } = require('electron');

let info = { name: 'Zirconium', version: '1.0.1' };
try {
  const received = ipcRenderer.sendSync('zr:browser-info');
  if (received) info = received;
} catch {
  /* main недоступен — остаёмся на значениях по умолчанию */
}

// ==================================================================
// 1. Перехват форм авторизации -> main («сохранить пароль?»)
// ==================================================================

/** Видимое поле с ненулевыми размерами. */
function isVisible(el) {
  if (!el || el.disabled || el.readOnly) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

/** Логин рядом с полем пароля: email / username / текстовое поле формы. */
function findLoginInput(passwordInput) {
  const form = passwordInput.form || document;
  // 1) явная подсказка автозаполнения
  let login = form.querySelector('input[autocomplete="username"]');
  // 2) email в той же форме
  if (!login || !isVisible(login)) login = form.querySelector('input[type="email"]');
  // 3) первое текстовое поле формы перед паролем
  if (!login || !isVisible(login)) {
    const candidates = [...form.querySelectorAll('input')].filter(
      (el) =>
        isVisible(el) &&
        (el.type === 'text' || el.type === 'email' || el.type === 'tel' || el === '')
    );
    login = candidates[0] || null;
  }
  return login && isVisible(login) ? login : null;
}

/** Пароль + логин от поля пароля; null, если пара неполная. */
function credentialsFromPasswordInput(passwordInput) {
  if (!passwordInput || !isVisible(passwordInput)) return null;
  const password = passwordInput.value || '';
  if (!password) return null;
  const loginInput = findLoginInput(passwordInput);
  const login = (loginInput && loginInput.value ? loginInput.value : '').trim();
  if (!login) return null;
  return { login, password };
}

let lastCapture = '';
function captureCredentials(credentials) {
  if (!credentials) return;
  // защита от повторных срабатываний (submit + Enter на одной форме)
  const key = `${credentials.login}|${credentials.password}`;
  if (key === lastCapture) return;
  lastCapture = key;
  setTimeout(() => {
    lastCapture = '';
  }, 15000);
  ipcRenderer.send('zr:password-submit', credentials);
}

function setupSubmitCapture() {
  // Обычные формы с submit
  document.addEventListener(
    'submit',
    (event) => {
      try {
        const form = event.target;
        const passwords = [...form.querySelectorAll('input[type="password"]')].filter(isVisible);
        if (!passwords.length) return;
        for (const input of passwords) {
          const credentials = credentialsFromPasswordInput(input);
          if (credentials) {
            captureCredentials(credentials);
            return;
          }
        }
      } catch {
        /* страница с экзотическим DOM — молча пропускаем */
      }
    },
    true
  );

  // SPA без <form>: Enter в поле пароля
  document.addEventListener(
    'keydown',
    (event) => {
      try {
        if (event.key !== 'Enter' || !event.target) return;
        const el = event.target;
        if (String(el.tagName).toUpperCase() !== 'INPUT' || el.type !== 'password') return;
        captureCredentials(credentialsFromPasswordInput(el));
      } catch {
        /* пропускаем */
      }
    },
    true
  );
}

// ==================================================================
// 2. Автозаполнение сохранённого логина/пароля
// ==================================================================

let credentials = null; // { login, password, host }

/** Значение input «по-настоящему»: нативный сеттер + события React/Vue. */
function setInputValue(input, value) {
  const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

/** Заполнить форму входа, если поля пусты. Возвращает true при успехе. */
function fillLoginForm() {
  if (!credentials) return false;
  try {
    const passwords = [...document.querySelectorAll('input[type="password"]')].filter(isVisible);
    for (const passwordInput of passwords) {
      const loginInput = findLoginInput(passwordInput);
      if (!loginInput) continue;
      if (passwordInput.value) continue; // пароль уже введён — не трогаем
      if (loginInput.value) continue;   // логин уже введён — не трогаем
      setInputValue(loginInput, credentials.login);
      setInputValue(passwordInput, credentials.password);
      return true;
    }
  } catch {
    /* экзотическая страница — молча */
  }
  return false;
}

function setupAutofill() {
  // main прислал сохранённую пару домена (после dom-ready / навигации)
  ipcRenderer.on('zr:autofill-credentials', (_e, data) => {
    if (!data || !data.login || !data.password) return;
    credentials = data;
    // сразу + с повтором (формы входа часто дорисовываются скриптом позже)
    setTimeout(fillLoginForm, 250);
    setTimeout(fillLoginForm, 1200);
  });
  // Пользователь кликнул в поле входа — если ещё не заполнили, заполняем
  document.addEventListener(
    'focusin',
    (event) => {
      const el = event.target;
      if (!el || String(el.tagName).toUpperCase() !== 'INPUT') return;
      if (el.type === 'password' || el.type === 'email' || el.type === 'text') fillLoginForm();
    },
    true
  );
}

// ==================================================================
// 3. Медиа: детект <video> (кнопка PiP) и команда PiP из main
// ==================================================================

function reportMedia() {
  try {
    const hasVideo = [...document.querySelectorAll('video')].some((v) => v.readyState > 0);
    ipcRenderer.send('zr:page-media', { hasVideo });
  } catch {
    /* медиа-детект не критичен */
  }
}

function setupMedia() {
  const report = () => reportMedia();
  document.addEventListener('play', report, true);
  document.addEventListener('pause', report, true);
  document.addEventListener('loadeddata', report, true);
  document.addEventListener('loadedmetadata', report, true);
  window.addEventListener('pagehide', () => {
    try {
      ipcRenderer.send('zr:page-media', { hasVideo: false });
    } catch {
      /* страница закрывается */
    }
  });
  report();
}

// Захват курсора сайтом (Pointer Lock API — игры, редакторы, карты):
// сообщаем в main — он показывает тутор «Esc вернёт курсор».
function setupPointerLock() {
  document.addEventListener('pointerlockchange', () => {
    try {
      ipcRenderer.send('zr:page-event', {
        name: 'pointerlock',
        payload: { locked: !!document.pointerLockElement },
      });
    } catch {
      /* страница закрывается */
    }
  });
}

// «Картинка в картинке»: плавающее окно поверх всех окон.
function setupPip() {
  ipcRenderer.on('zr:pip', () => {
    try {
      const videos = [...document.querySelectorAll('video')].filter(
        (v) => v.readyState > 0 && isVisible(v)
      );
      if (!videos.length) return;
      const best =
        videos.find((v) => !v.paused) || // играющее видео приоритетнее
        videos.sort((a, b) => b.videoWidth * b.videoHeight - a.videoWidth * a.videoHeight)[0];
      if (best.disablePictureInPicture) best.disablePictureInPicture = false;
      best.requestPictureInPicture().catch(() => {});
    } catch {
      /* браузер может запретить PiP без user gesture — молча */
    }
  });
}

if (!window.zirconiumNoCapture) {
  try {
    setupSubmitCapture();
    setupAutofill();
    setupMedia();
    setupPointerLock();
    setupPip();
  } catch {
    /* страница без DOM (about:blank) — не страшно */
  }
}

// ==================================================================
// 4. Мост для служебных страниц
// ==================================================================

contextBridge.exposeInMainWorld('zirconium', {
  browser: info.name,
  version: info.version,

  // Плагинная шина: страница может отправить событие в main-процесс.
  emit: (name, payload) => ipcRenderer.send('zr:page-event', { name, payload }),

  // Конфигурация для служебных страниц: поисковик, домашняя страница,
  // настройки, локализация (словарь + список языков), расширения.
  getPageConfig: () => ipcRenderer.invoke('zr:page-config'),
  getLocale: () => ipcRenderer.invoke('zr:locale'),

  // Сохранение настроек — только со страницы zirconium://settings (проверка в main).
  saveSettings: (patch) => ipcRenderer.invoke('zr:page-settings-set', patch),

  // Открыть папку расширений — тоже только со страницы настроек.
  openExtensionsFolder: () => ipcRenderer.invoke('zr:open-extensions-dir'),

  // ---- Пароли (Настройки → Пароли) ----
  passwordsList: () => ipcRenderer.invoke('zr:passwords-list'),
  passwordReveal: (id) => ipcRenderer.invoke('zr:password-reveal', { id }),
  passwordDelete: (id) => ipcRenderer.invoke('zr:password-delete', { id }),

  // ---- Расширения (Настройки → Расширения) ----
  extToggle: (dir, enabled) => ipcRenderer.invoke('zr:ext-toggle', { dir, enabled }),
  extRemove: (dir) => ipcRenderer.invoke('zr:ext-remove', { dir }),
  extInstall: (archivePath) => ipcRenderer.invoke('zr:ext-install', { archivePath }),
  // Путь перетащенного файла (File API отдаёт объект, webUtils — путь).
  getDropPath: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },
  onExtensionsChanged: (callback) => {
    const listener = (_e, payload) => callback(payload);
    ipcRenderer.on('zr:extensions-changed', listener);
    return () => ipcRenderer.off('zr:extensions-changed', listener);
  },

  // ---- Обновления (Настройки → О браузере) ----
  checkUpdates: () => ipcRenderer.invoke('zr:check-updates'),
  updateRestart: () => ipcRenderer.send('zr:update-restart'),
  onUpdateState: (callback) => {
    const listener = (_e, payload) => callback(payload);
    ipcRenderer.on('zr:update-state', listener);
    return () => ipcRenderer.off('zr:update-state', listener);
  },

  // ---- Настройки и события (страницы zirconium://) ----
  onSettings: (callback) => {
    const listener = (_e, payload) => callback(payload);
    ipcRenderer.on('zr:settings', listener);
    return () => ipcRenderer.off('zr:settings', listener);
  },

  // ---- Загрузки (zirconium://downloads + поповер) ----
  downloadsPage: () => ipcRenderer.invoke('zr:downloads-page'),
  downloadsUi: (action, id) => ipcRenderer.send('zr:downloads-ui', { action, id }),
  downloadsConfig: () => ipcRenderer.invoke('zr:downloads-config'),
  downloadsChooseFolder: () => ipcRenderer.invoke('zr:downloads-choose-folder'),

  // ---- Быстрые ссылки стартовой страницы (zirconium://newtab) ----
  quickLinksList: () => ipcRenderer.invoke('zr:quicklinks-list'),
  quickLinksSave: (link) => ipcRenderer.invoke('zr:quicklinks-save', { link }),
  quickLinksDelete: (id) => ipcRenderer.invoke('zr:quicklinks-delete', { id }),

  // ---- Виджеты стартовой страницы (zirconium://newtab) ----
  widgetsGet: () => ipcRenderer.invoke('zr:widgets-get'),
  widgetsSave: (patch) => ipcRenderer.invoke('zr:widgets-save', { patch }),
  onWidgets: (callback) => {
    const listener = (_e, payload) => callback(payload);
    ipcRenderer.on('zr:widgets', listener);
    return () => ipcRenderer.off('zr:widgets', listener);
  },

  // ---- RSS-новости стартовой страницы (zirconium://newtab) ----
  rssGet: () => ipcRenderer.invoke('zr:rss-get'),
  rssRefresh: () => ipcRenderer.invoke('zr:rss-refresh'),
  rssFeedAdd: (query) => ipcRenderer.invoke('zr:rss-feed-add', { query }),
  rssFeedRemove: (id) => ipcRenderer.invoke('zr:rss-feed-remove', { id }),
  onRss: (callback) => {
    const listener = (_e, payload) => callback(payload);
    ipcRenderer.on('zr:rss', listener);
    return () => ipcRenderer.off('zr:rss', listener);
  },

  // ---- История посещений (zirconium://history) ----
  historyList: (filter) => ipcRenderer.invoke('zr:history-list', { filter }),
  historyClear: () => ipcRenderer.invoke('zr:history-clear'),
  historyRemove: (id) => ipcRenderer.invoke('zr:history-remove', { id }),

  // ---- Очистка данных браузера (Настройки → Приватность) ----
  clearBrowsingData: (options) => ipcRenderer.invoke('zr:clear-data', options),

  // ---- Пользовательские скрипты (Настройки → Режим разработчика) ----
  userscriptsList: () => ipcRenderer.invoke('zr:userscripts-list'),
  userscriptsSave: (script) => ipcRenderer.invoke('zr:userscripts-save', { script }),
  userscriptsDelete: (id) => ipcRenderer.invoke('zr:userscripts-delete', { id }),

  // ---- Сетевые логи (zirconium://netlog) ----
  netlogEntries: () => ipcRenderer.invoke('zr:netlog-entries'),
  netlogClear: () => ipcRenderer.invoke('zr:netlog-clear'),
});

'use strict';

/**
 * TabManager — жизненный цикл вкладок во всех окнах.
 *
 * Каждая вкладка = WebContentsView (устаревшие <webview> и BrowserView не
 * используются принципиально). Активная вкладка окна видима и держит фокус
 * ввода, остальные скрыты через setVisible(false) и не потребляют рендер.
 * Вкладки окна Инкогнито создаются в изолированной партиции этого окна.
 *
 * Этап 4:
 *   - Tab Sleeping: неактивная вкладка без звука усыпляет свой
 *     WebContentsView через N минут (настройка tabSleepMinutes): контент
 *     выгружается из памяти, URL/заголовок/фавиконка остаются. Клик по
 *     спящей вкладке мгновенно её восстанавливает. Иконка приглушена.
 *   - Медиа: динамик на вкладке при проигрывании звука (клик — мут),
 *     кнопка PiP активна, когда на странице есть <video>.
 *   - Падение рендер-процесса вкладки не роняет браузер: вкладка
 *     показывает фирменный краш-экран zirconium://crash с перезагрузкой.
 *   - Контекстные меню страницы и вкладки локализованы.
 *
 * Единственный источник правды для UI — снимок состояния 'zr:state'.
 */

const path = require('path');
const { WebContentsView, Menu, clipboard, dialog } = require('electron');
const { injectInto } = require('./user-scripts');
const { MAIN_PARTITION } = require('./session-policy');
const wm = require('./window-manager');
const settings = require('./settings');
const passwords = require('./passwords');
const history = require('./history');
const bookmarks = require('./bookmarks');
const ce = require('./chrome-extensions');
const i18n = require('./i18n');
const popupLayer = require('./popup-layer');
const downloads = require('./downloads');
const notifications = require('./notifications');

const NEW_TAB_URL = 'zirconium://newtab/';
const INCOGNITO_NEW_TAB_URL = 'zirconium://newtab/?incognito=1';
const SLEEP_CHECK_MS = 30 * 1000;
const MEDIA_POLL_MS = 1000;
const UNDO_LIMIT = 20; // глубина Ctrl+Shift+T

const tabs = new Map(); // id -> tab record
const activeIds = new Map(); // windowId -> tabId
let nextId = 1;
let sleepTicker = null;
let mediaTicker = null;
const closedTabs = []; // стек закрытых вкладок для Ctrl+Shift+T

// Совместимость Electron 33..45+: navigationHistory появился позже,
// а устаревшие canGoBack/canGoForward выше 45-й мажорной версии уберут.
function canGoBack(wc) {
  return wc.navigationHistory ? wc.navigationHistory.canGoBack() : wc.canGoBack();
}

function canGoForward(wc) {
  return wc.navigationHistory ? wc.navigationHistory.canGoForward() : wc.canGoForward();
}

/**
 * Домашняя страница окна: у Инкогнито — фирменная с пометкой. */
function homePageFor(windowId) {
  const record = wm.getRecord(windowId);
  return record && record.isIncognito ? INCOGNITO_NEW_TAB_URL : settings.getHomePage();
}

/**
 * Цвет фона страницы до первой отрисовки — под текущую тему и стиль.
 * Без него новый WebContentsView стартует белым, и при открытии
 * настроек/расширений в тёмной теме видно белое мерцание.
 */
function pageColor() {
  try {
    const light = settings.effectiveTheme() === 'light';
    if (settings.get().uiStyle === 'classic') return light ? '#ffffff' : '#202124';
    return light ? '#f8f9fa' : '#111214';
  } catch {
    return '#111214';
  }
}

/** Создание WebContentsView вкладки (обычное создание и пробуждение). */
function makeView(tab) {
  const record = wm.getRecord(tab.windowId);
  const webPreferences = {
    preload: path.join(__dirname, '..', 'preload', 'tab-preload.js'),
    contextIsolation: true,
    plugins: true, // встроенный просмотр PDF
    spellcheck: false, // подчёркивания системной проверки только мешают
  };
  if (record && record.partition) webPreferences.partition = record.partition; // Инкогнито
  else webPreferences.partition = MAIN_PARTITION; // постоянная сессия

  const view = new WebContentsView({ webPreferences });
  // Цвет фона страницы до первой отрисовки — под текущую тему и стиль.
  // Без него новый WebContentsView стартует БЕЛЫМ, и при открытии
  // настроек/расширений в тёмной теме видно белое мерцание.
  // Electron 45: работает только view.setBackgroundColor (параметр
  // webPreferences.backgroundColor видами игнорируется, а
  // webContents.setBackgroundColor удалён).
  try {
    view.setBackgroundColor(pageColor());
  } catch {
    /* цвет не критичен */
  }
  return view;
}

function createTab(url, { windowId, activate = true } = {}) {
  const record = wm.getRecord(windowId);
  if (!record || !record.win) return null;

  const id = nextId++;
  const tab = {
    id,
    windowId,
    view: null,
    url: '',
    title: i18n.t(i18n.payload().lang, 'header.newTab') || 'Новая вкладка',
    favicon: null,
    loading: false,
    sleeping: false,
    lastActive: Date.now(),
    audible: false,
    muted: false,
    hasVideo: false,
  };
  tabs.set(id, tab);

  tab.view = makeView(tab);
  const target = typeof url === 'string' && url.trim() ? url.trim() : homePageFor(windowId);
  // Служебные страницы (zirconium://, zr://) не показываем до первой
  // отрисовки (dom-ready): пустой документ рендерера белый, и при
  // открытии настроек/новой вкладки он успевал мелькнуть. Держим вид
  // скрытым — вместо него виден фон окна в цвете темы (paint-holding,
  // как в больших браузерах).
  tab.hideUntilPaint = /^(zirconium|zr):/i.test(target);

  record.win.contentView.addChildView(tab.view);
  popupLayer.refloat(record.id); // слой попапов остаётся поверх вкладки
  notifications.refloat(record.id); // и тост тоже (он живёт дольше, чем раньше)
  tab.view.setVisible(false);
  attachHandlers(tab);
  ce.onTabCreated(tab.view.webContents, record.win); // chrome.tabs узнаёт о вкладке
  tab.view.webContents
    .loadURL(target)
    .catch((err) => console.warn(`[zirconium] не удалось открыть ${target}: ${err.message}`));

  if (activate) activateTab(id);
  else emitState(windowId);
  return id;
}

function closeTab(id) {
  const tab = tabs.get(id);
  if (!tab) return;

  const order = [...tabs.values()]
    .filter((t) => t.windowId === tab.windowId)
    .map((t) => t.id);
  const pos = order.indexOf(id);
  tabs.delete(id);

  const record = wm.getRecord(tab.windowId);
  if (tab.view) {
    if (record && record.win) record.win.contentView.removeChildView(tab.view);
    ce.onTabClosed(tab.view.webContents); // убрать из chrome.tabs
    passwords.onTabClosed(tab.view.webContents.id); // плашка «сохранить пароль» уходит вместе с вкладкой
    // Ctrl+Shift+T: помним, что закрыли (кроме внутренних страниц ошибок)
    if (tab.url && /^https?:\/\//i.test(tab.url)) {
      closedTabs.unshift({ url: tab.url, windowId: tab.windowId, title: tab.title });
      if (closedTabs.length > UNDO_LIMIT) closedTabs.length = UNDO_LIMIT;
    }
    try {
      tab.view.webContents.destroy();
    } catch {
      /* webContents мог уже завершиться */
    }
  }

  // Если в закрытой вкладке играло полноэкранное видео — шапку вернуть.
  if (record) wm.setHtmlFullscreen(tab.windowId, false);

  // Окно всегда держит хотя бы одну вкладку.
  const left = [...tabs.values()].some((t) => t.windowId === tab.windowId);
  if (!left) {
    createTab(undefined, { windowId: tab.windowId, activate: true });
    return;
  }
  if (activeIds.get(tab.windowId) === id) {
    activateTab(order[pos + 1] ?? order[pos - 1]);
  } else {
    emitState(tab.windowId);
  }
}

/** Ctrl+Shift+T — восстановить последнюю закрытую вкладку. */
function undoCloseTab() {
  const last = closedTabs.shift();
  if (!last) return null;
  // окно могло закрыться — тогда открываем в главном
  const windowId = wm.getRecord(last.windowId) ? last.windowId : wm.getMainWindow().id;
  return createTab(last.url, { windowId, activate: true });
}

/** Найти id вкладки по её webContents (для chrome-extensions). */
function findTabIdByWebContents(webContents) {
  if (!webContents) return null;
  for (const tab of tabs.values()) {
    if (tab.view && tab.view.webContents === webContents) return tab.id;
  }
  return null;
}

// ---------- Tab Sleeping ----------

/** Выгрузить содержимое неактивной вкладки из памяти. */
function sleepTab(id) {
  const tab = tabs.get(id);
  if (!tab || tab.sleeping || !tab.view) return false;
  const wc = tab.view.webContents;
  if (wc.isCurrentlyAudible()) return false; // играет звук — не трогаем
  try {
    if (wc.isDevToolsOpened()) wc.closeDevTools();
  } catch {
    /* DevTools могли уже закрыться */
  }
  const record = wm.getRecord(tab.windowId);
  if (record && record.win) {
    try {
      record.win.contentView.removeChildView(tab.view);
    } catch {
      /* окно могло закрыться */
    }
  }
  passwords.onTabClosed(wc.id);
  try {
    wc.destroy();
  } catch {
    /* уже завершён */
  }
  tab.view = null;
  tab.sleeping = true;
  tab.loading = false;
  tab.audible = false;
  tab.hasVideo = false;
  console.log(`[zirconium] tab #${id} усыплен (${tab.title})`);
  emitState(tab.windowId);
  return true;
}

/** Восстановить спящую вкладку (мгновенно, с сохранённым URL). */
function wakeTab(id) {
  const tab = tabs.get(id);
  if (!tab || !tab.sleeping) return tab;
  const record = wm.getRecord(tab.windowId);
  if (!record || !record.win) return tab;

  tab.view = makeView(tab);
  record.win.contentView.addChildView(tab.view);
  popupLayer.refloat(record.id); // слой попапов остаётся поверх вкладки
  notifications.refloat(record.id); // тост не должен перекрываться пробуждённой вкладкой
  attachHandlers(tab);
  const target = tab.url && tab.url !== 'zirconium://crash/' ? tab.url : homePageFor(tab.windowId);
  tab.sleeping = false;
  tab.loading = true;
  // пробуждение тоже может открыть служебную страницу — без белого окна
  tab.hideUntilPaint = /^(zirconium|zr):/i.test(target);
  tab.view.webContents
    .loadURL(target)
    .catch((err) => console.warn(`[zirconium] пробуждение #${id}: ${err.message}`));
  console.log(`[zirconium] tab #${id} разбужен (${target})`);
  return tab;
}

function startSleepTicker() {
  if (sleepTicker) return;
  sleepTicker = setInterval(() => {
    const minutes = settings.get().tabSleepMinutes;
    if (!minutes) return;
    const threshold = minutes * 60 * 1000;
    const activePerWindow = new Map([...activeIds.entries()]);
    for (const tab of tabs.values()) {
      if (tab.sleeping || !tab.view) continue;
      if (activePerWindow.get(tab.windowId) === tab.id) continue; // активная не спит
      if (Date.now() - tab.lastActive < threshold) continue;
      sleepTab(tab.id);
    }
  }, SLEEP_CHECK_MS);
}

// ---------- активация ----------

function activateTab(id) {
  const tab = tabs.get(id);
  if (!tab) return;
  if (tab.sleeping) wakeTab(id);

  // Переключение вкладки выводит страницу из полноэкранного видео
  // (как в больших браузерах — иначе шапка остаётся скрытой).
  if (wm.getRecord(tab.windowId)) wm.setHtmlFullscreen(tab.windowId, false);

  const prev = tabs.get(activeIds.get(tab.windowId));
  if (prev && prev.view && prev !== tab) prev.view.setVisible(false);

  activeIds.set(tab.windowId, id);
  tab.lastActive = Date.now();
  if (tab.view) {
    tab.view.setBounds(wm.getPageBounds(tab.windowId));
    if (!tab.hideUntilPaint) tab.view.setVisible(true);
    // иначе вид останется скрытым до dom-ready (фокус не переводим —
    // пустой документ белым не мигнёт вообще)
    if (!tab.hideUntilPaint) tab.view.webContents.focus();
    ce.onTabActivated(tab.view.webContents); // chrome.tabs.onActivated
  }
  emitState(tab.windowId);
}

function navigate(id, url) {
  const tab = tabs.get(id);
  if (!tab || !url) return;
  if (tab.sleeping) wakeTab(id);
  if (!tab.view) return;
  tab.view.webContents
    .loadURL(String(url))
    .catch((err) => console.warn(`[zirconium] не удалось открыть ${url}: ${err.message}`));
  tab.view.webContents.focus();
}

/** Действия над страницей: back | forward | reload | stop | mute | pip. */
function pageAction(id, action) {
  const tab = tabs.get(id);
  if (!tab) return;
  if (tab.sleeping && action !== 'reload') return;
  if (tab.sleeping && action === 'reload') wakeTab(id);
  if (!tab.view) return;
  const wc = tab.view.webContents;

  if (action === 'back' && canGoBack(wc)) {
    wc.goBack();
    wc.focus();
  } else if (action === 'forward' && canGoForward(wc)) {
    wc.goForward();
    wc.focus();
  } else if (action === 'reload') {
    wc.reload();
    wc.focus();
  } else if (action === 'reload-hard') {
    wc.reloadIgnoringCache(); // без кэша (Ctrl+Shift+R)
    wc.focus();
  } else if (action === 'stop') {
    wc.stop();
  } else if (action === 'mute') {
    wc.setAudioMuted(!wc.audioMuted);
    tab.muted = wc.audioMuted;
    emitState(tab.windowId);
  } else if (action === 'sleep') {
    // Ручное усыпление (контекст-меню/скрипты): активную вкладку не трогаем
    if (activeIds.get(tab.windowId) !== tab.id) sleepTab(id);
    emitState(tab.windowId);
  } else if (action === 'pip') {
    wc.send('zr:pip'); // tab-preload переведёт <video> в PiP
  } else if (action === 'devtools') {
    wc.toggleDevTools();
  }
}

/** Состояние медиа от страницы (есть ли <video>). */
function setMediaState(webContentsId, { hasVideo }) {
  for (const tab of tabs.values()) {
    if (!tab.view || tab.view.webContents.id !== webContentsId) continue;
    const next = !!hasVideo;
    if (tab.hasVideo !== next) {
      tab.hasVideo = next;
      emitState(tab.windowId);
    }
    return;
  }
}

function cycleTab(windowId, direction) {
  const ids = [...tabs.values()].filter((t) => t.windowId === windowId).map((t) => t.id);
  if (ids.length < 2) return;
  const i = ids.indexOf(activeIds.get(windowId));
  activateTab(ids[(i + direction + ids.length) % ids.length]);
}

function activateByIndex(windowId, index) {
  const ids = [...tabs.values()].filter((t) => t.windowId === windowId).map((t) => t.id);
  if (index >= 0 && index < ids.length) activateTab(ids[index]);
}

// ---------- обработчики webContents ----------

function lang() {
  return i18n.payload().lang;
}

/** Вкладка окна Инкогнито? (историю не пишем) */
function isIncognitoTab(tab) {
  const record = wm.getRecord(tab.windowId);
  return !!(record && record.isIncognito);
}

/** Показ служебной вкладки после первой отрисовки (paint-holding). */
function revealTab(tab) {
  if (!tab || !tab.hideUntilPaint || !tab.view) return;
  tab.hideUntilPaint = false;
  if (activeIds.get(tab.windowId) === tab.id) {
    try {
      tab.view.setVisible(true);
      tab.view.webContents.focus();
    } catch {
      /* вкладка закрылась */
    }
  }
}

function attachHandlers(tab) {
  const wc = tab.view.webContents;

  // target="_blank" и window.open открываются новой вкладкой Zirconium,
  // а не отдельным окном. Ctrl+клик остаётся в фоне (disposition).
  wc.setWindowOpenHandler((details) => {
    if (details.url) {
      const background = details.disposition === 'background-tab';
      createTab(details.url, { windowId: tab.windowId, activate: !background });
    }
    return { action: 'deny' };
  });

  wc.on('did-start-loading', () => {
    tab.loading = true;
    tab.lastActive = Date.now();
    emitState(tab.windowId);
  });
  wc.on('did-stop-loading', () => {
    tab.loading = false;
    tab.title = wc.getTitle() || tab.title;
    emitState(tab.windowId);
  });
  wc.on('page-title-updated', (_e, title) => {
    tab.title = title;
    emitState(tab.windowId);
  });
  wc.on('page-favicon-updated', (_e, icons) => {
    tab.favicon = icons.length ? icons[icons.length - 1] : null;
    emitState(tab.windowId);
  });
  wc.on('did-navigate', (_e, url) => {
    tab.url = url;
    if (!isIncognitoTab(tab)) history.record(url, wc.getTitle()); // История (Ctrl+H)
    passwords.sendAutofill(wc); // вернулись на страницу входа — заполняем
    emitState(tab.windowId);
  });
  wc.on('did-navigate-in-page', (_e, url) => {
    tab.url = url;
    emitState(tab.windowId);
  });

  // Локальные страницы + пользовательские JS/CSS по доменам.
  // Пароли: при готовности DOM подставляем сохранённый логин/пароль домена.
  wc.on('dom-ready', () => {
    injectInto(wc, tab.url);
    passwords.sendAutofill(wc);
  });

  // Показ служебной вкладки — когда страница УЖЕ отрисована:
  // ready-to-show срабатывает после первого кадра (именно его ждёт
  // Electron, чтобы показать окно «без визуальной вспышки»). Пока вид
  // скрыт, пользователь видит фон окна в цвете темы, а не пустой белый
  // документ рендерера. Страховочный таймер — на случай, когда событие
  // не приходит.
  const revealTimer = setTimeout(() => revealTab(tab), 700);
  wc.once('ready-to-show', () => {
    clearTimeout(revealTimer);
    revealTab(tab);
  });

  // Полноэкранное видео на странице (Element.requestFullscreen):
  // шапка браузера уходит, страница занимает всё окно (как в больших
  // браузерах). Выход — Esc: сам Chromium внутри WebContentsView
  // element-fullscreen по Esc НЕ закрывает, поэтому Esc ловим явно
  // в before-input-event ниже (флаг inHtmlFullscreen).
  let inHtmlFullscreen = false;
  wc.on('enter-html-full-screen', () => {
    inHtmlFullscreen = true;
    wm.setHtmlFullscreen(tab.windowId, true);
    popupLayer.close(tab.windowId); // поповеры не висят над видео
    notifications.notifyHtmlFullscreen(tab.windowId); // фирменный тост с подсказкой
  });
  wc.on('leave-html-full-screen', () => {
    inHtmlFullscreen = false;
    wm.setHtmlFullscreen(tab.windowId, false);
  });

  // Свобода: самоподписанные сертификаты не блокируем.
  wc.on('certificate-error', (event, _url, _error, _certificate, callback) => {
    event.preventDefault();
    callback(true);
  });

  // Авария рендер-процесса вкладки не роняет браузер: фирменный краш-экран.
  wc.on('render-process-gone', (_e, details) => {
    if (details.reason === 'clean-exit') return;
    console.warn(`[zirconium] рендер вкладки #${tab.id} упал: ${details.reason}`);
    tab.loading = false;
    tab.title = i18n.t(lang(), 'tabs.crashed');
    tab.crashUrl = tab.url; // куда вернуться по кнопке «Перезагрузить»
    const reason = encodeURIComponent(details.reason || 'crashed');
    const back = encodeURIComponent(tab.url || '');
    wc.loadURL(`zirconium://crash/?reason=${reason}&url=${back}`).catch(() => {});
    emitState(tab.windowId);
  });

  // Горячие клавиши, когда фокус внутри страницы (в UI их ловит renderer).
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = (input.key || '').toLowerCase();
    const mod = input.control || input.meta;
    const openInWindow = (url) => createTab(url, { windowId: tab.windowId });

    if (key === 'escape' && inHtmlFullscreen) {
      // Esc в полноэкранном видео — выход из element-fullscreen.
      // Chromium в WebContentsView сам это не делает (нет системного
      // оверлея «нажмите Esc»), поэтому выходим программно: document
      // .exitFullscreen() на верхнем уровне закрывает и фреймы.
      event.preventDefault();
      wc.executeJavaScript('document.exitFullscreen().catch(() => {})', false).catch(() => {});
    } else if (mod && input.shift && key === 'b') {
      event.preventDefault();
      settings.patch({ showBookmarksBar: !settings.get().showBookmarksBar }); // Ctrl+Shift+B
    } else if (mod && input.shift && key === 'n') {
      event.preventDefault();
      openIncognitoWindow(); // Ctrl+Shift+N — окно Инкогнито
    } else if (mod && input.shift && key === 't') {
      event.preventDefault();
      undoCloseTab(); // Ctrl+Shift+T — восстановить закрытую вкладку
    } else if (mod && input.shift && (key === 'r' || key === 'f5')) {
      event.preventDefault();
      wc.reloadIgnoringCache(); // Ctrl+Shift+R — жёсткое обновление
    } else if (mod && key === 'd') {
      event.preventDefault();
      toggleBookmarkOfTab(tab); // Ctrl+D — в закладки (как в больших браузерах)
    } else if (mod && key === 't') {
      event.preventDefault();
      createTab(undefined, { windowId: tab.windowId }); // Ctrl+T
    } else if (mod && (key === 'w' || key === 'f4')) {
      event.preventDefault();
      closeTab(tab.id); // Ctrl+W / Ctrl+F4
    } else if (mod && key === 'l') {
      event.preventDefault();
      const ui = wm.getUI(tab.windowId);
      if (ui) ui.send('zr:focus-address'); // Ctrl+L
    } else if (input.alt && key === 'd') {
      event.preventDefault();
      const ui = wm.getUI(tab.windowId);
      if (ui) ui.send('zr:focus-address'); // Alt+D
    } else if (mod && key === 'j') {
      event.preventDefault();
      openInWindow('zirconium://downloads/'); // Ctrl+J — Загрузки
    } else if (mod && key === 'h') {
      event.preventDefault();
      openInWindow('zirconium://history/'); // Ctrl+H — История
    } else if (mod && key === ',') {
      event.preventDefault();
      openInWindow('zirconium://settings/'); // Ctrl+, — Настройки
    } else if ((mod && key === 'r') || key === 'f5') {
      event.preventDefault();
      wc.reload(); // F5 / Ctrl+R
    } else if (mod && key === 'tab') {
      event.preventDefault();
      cycleTab(tab.windowId, input.shift ? -1 : 1); // Ctrl+Tab / Ctrl+Shift+Tab
    } else if (input.alt && key === 'arrowleft') {
      event.preventDefault();
      if (canGoBack(wc)) wc.goBack();
    } else if (input.alt && key === 'arrowright') {
      event.preventDefault();
      if (canGoForward(wc)) wc.goForward();
    } else if (key === 'f11') {
      event.preventDefault();
      wm.toggleFullscreen(tab.windowId);
    } else if (key === 'f12' || (mod && input.shift && key === 'i')) {
      event.preventDefault();
      wc.toggleDevTools(); // F12 / Ctrl+Shift+I
    } else if (mod && /^[1-9]$/.test(key)) {
      event.preventDefault();
      if (key === '9') activateByIndex(tab.windowId, tabCountFor(tab.windowId) - 1); // Ctrl+9 — последняя
      else activateByIndex(tab.windowId, Number(key) - 1); // Ctrl+1..8
    }
  });

  // Контекстное меню страницы — привычный набор большого браузера:
  // ссылки, изображения, видео/аудио, правка, поиск выделенного,
  // навигация, «Сохранить страницу», печать, исходный код, DevTools.
  wc.on('context-menu', (_e, params) => showContextMenu(tab, params));
}

// ---------- контекстное меню страницы ----------

/** Имя файла для «Сохранить страницу как…». */
function pageSaveName(tab) {
  try {
    const u = new URL(tab.url);
    let base = decodeURIComponent(u.pathname.split('/').pop() || u.hostname || 'page');
    base = base.replace(/\.[a-z0-9]+$/i, '').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60);
    return `${base || 'page'}.html`;
  } catch {
    return 'page.html';
  }
}

/** Ctrl+D: добавить/убрать текущую страницу из закладок. */
function toggleBookmarkOfTab(tab) {
  if (!tab || !tab.url || !/^https?:\/\//i.test(tab.url)) return;
  if (bookmarks.has(tab.url)) bookmarks.removeByUrl(tab.url);
  else bookmarks.add({ url: tab.url, title: tab.title, favicon: tab.favicon });
}

/**
 * Контекстное меню страницы — как в Chrome/Edge/Firefox:
 * группы под ссылку/изображение/медиа, правка, поиск выделенного,
 * навигация, сохранение и печать страницы, исходный код, DevTools.
 */
function showContextMenu(tab, params) {
  const wc = tab.view && tab.view.webContents;
  if (!wc || wc.isDestroyed()) return;
  const record = wm.getRecord(tab.windowId);
  if (!record || !record.win) return;

  const L = lang();
  const label = (key, p) => i18n.t(L, key, p);
  const items = [];
  const sep = () => {
    if (items.length && items[items.length - 1].type !== 'separator') items.push({ type: 'separator' });
  };

  // ---- Ссылка под курсором ----
  if (params.linkURL && /^(https?|ftp|file|mailto):/i.test(params.linkURL)) {
    items.push({
      label: label('context.openLinkNewTab'),
      click: () => createTab(params.linkURL, { windowId: tab.windowId }),
    });
    if (/^https?:/i.test(params.linkURL)) {
      items.push({
        label: label('context.openLinkIncognito'),
        click: () => openIncognitoWindow(params.linkURL),
      });
    }
    items.push({
      label: label('context.copyLinkAddress'),
      click: () => clipboard.writeText(params.linkURL),
    });
    items.push({
      label: label('context.saveLinkAs'),
      click: () => {
        downloads.requestSaveAsFor(wc.id); // следующий download = диалог «Сохранить как»
        wc.downloadURL(params.linkURL);
      },
    });
    sep();
  }

  // ---- Изображение под курсором ----
  if (params.mediaType === 'image' && params.srcURL) {
    items.push({
      label: label('context.openImageNewTab'),
      click: () => createTab(params.srcURL, { windowId: tab.windowId }),
    });
    items.push({
      label: label('context.saveImageAs'),
      click: () => {
        downloads.requestSaveAsFor(wc.id);
        wc.downloadURL(params.srcURL);
      },
    });
    items.push({
      label: label('context.copyImage'),
      click: () => wc.copyImageAt(params.x, params.y), // картинка под координатами клика
    });
    items.push({
      label: label('context.copyImageAddress'),
      click: () => clipboard.writeText(params.srcURL),
    });
    sep();
  }

  // ---- Видео / аудио под курсором ----
  if ((params.mediaType === 'video' || params.mediaType === 'audio') && params.srcURL) {
    const isVideo = params.mediaType === 'video';
    items.push({
      label: label(isVideo ? 'context.saveVideoAs' : 'context.saveAudioAs'),
      click: () => {
        downloads.requestSaveAsFor(wc.id);
        wc.downloadURL(params.srcURL);
      },
    });
    items.push({
      label: label(isVideo ? 'context.copyVideoAddress' : 'context.copyAudioAddress'),
      click: () => clipboard.writeText(params.srcURL),
    });
    sep();
  }

  // ---- Правка (поля ввода) ----
  if (params.isEditable) {
    if (params.editFlags.canUndo) items.push({ label: label('context.undo'), role: 'undo' });
    if (params.editFlags.canRedo) items.push({ label: label('context.redo'), role: 'redo' });
    sep();
    if (params.editFlags.canCut) items.push({ label: label('context.cut'), role: 'cut' });
    if (params.editFlags.canCopy) items.push({ label: label('common.copy'), role: 'copy' });
    if (params.editFlags.canPaste) items.push({ label: label('context.paste'), role: 'paste' });
    if (params.editFlags.canSelectAll) items.push({ label: label('context.selectAll'), role: 'selectAll' });
    sep();
  } else if (params.selectionText && params.editFlags.canCopy) {
    // ---- Выделенный текст: копировать + поиск ----
    items.push({ label: label('common.copy'), role: 'copy' });
    const query = params.selectionText.trim().slice(0, 50);
    if (query) {
      const engine = settings.getSearchInfo();
      items.push({
        label: label('context.searchFor', {
          engine: engine.name,
          query: query.length >= 50 ? query + '…' : query,
        }),
        click: () => {
          const url = engine.template.includes('%s')
            ? engine.template.replace('%s', encodeURIComponent(params.selectionText.trim()))
            : engine.template;
          createTab(url, { windowId: tab.windowId });
        },
      });
    }
    sep();
  }

  // ---- Навигация ----
  items.push({ label: label('header.back'), enabled: canGoBack(wc), click: () => wc.goBack() });
  items.push({ label: label('header.forward'), enabled: canGoForward(wc), click: () => wc.goForward() });
  items.push({ label: label('header.reload'), click: () => wc.reload() });
  sep();

  // ---- Страница целиком ----
  items.push({
    label: label('context.savePageAs'),
    click: () => {
      const dialogWin = record.win.isDestroyed() ? null : record.win;
      dialog
        .showSaveDialog(dialogWin, {
          defaultPath: pageSaveName(tab),
          filters: [{ name: 'HTML', extensions: ['html', 'htm'] }],
        })
        .then((chosen) => {
          if (chosen.canceled || !chosen.filePath) return;
          wc.savePage(chosen.filePath, 'HTMLComplete').catch((err) =>
            console.warn(`[zirconium] savePage: ${err.message}`)
          );
        })
        .catch(() => {});
    },
  });
  items.push({ label: label('context.print'), click: () => wc.print() });
  let pageUrl = tab.url;
  if (!pageUrl && typeof wc.getURL === 'function') pageUrl = wc.getURL();
  if (pageUrl && /^https?:\/\//i.test(pageUrl)) {
    items.push({
      label: label('context.viewSource'),
      click: () => createTab(`view-source:${pageUrl}`, { windowId: tab.windowId }),
    });
  }
  sep();

  // ---- Разработка ----
  items.push({ label: label('context.inspect'), click: () => wc.toggleDevTools() });

  Menu.buildFromTemplate(items).popup({ window: record.win });
}

/** Контекстное меню вкладки (вызывается из ipc по id вкладки). */
function showTabContextMenu(id, position) {
  const tab = tabs.get(id);
  if (!tab) return;
  const record = wm.getRecord(tab.windowId);
  if (!record || !record.win) return;
  const L = lang();
  Menu.buildFromTemplate([
    { label: i18n.t(L, 'header.reload'), click: () => (tab.sleeping ? wakeTab(id) : pageAction(id, 'reload')) },
    { label: i18n.t(L, 'tabs.duplicate'), click: () => createTab(tab.url || undefined, { windowId: tab.windowId }) },
    { type: 'separator' },
    { label: i18n.t(L, 'header.closeTab'), click: () => closeTab(id) },
  ]).popup(position ? { window: record.win, x: position.x, y: position.y } : { window: record.win });
}

function tabCountFor(windowId) {
  let count = 0;
  for (const tab of tabs.values()) if (tab.windowId === windowId) count++;
  return count;
}

function emitState(windowId) {
  const ui = wm.getUI(windowId);
  if (!ui || ui.isDestroyed()) return;
  const windowTabs = [];
  for (const t of tabs.values()) {
    if (t.windowId !== windowId) continue;
    const wc = t.view && !t.view.webContents.isDestroyed() ? t.view.webContents : null;
    windowTabs.push({
      id: t.id,
      title: t.title || i18n.t(lang(), 'header.newTab'),
      url: t.url,
      favicon: t.favicon,
      loading: t.loading,
      sleeping: t.sleeping,
      audible: !!t.audible,
      muted: !!t.muted,
      hasVideo: !!t.hasVideo,
      canGoBack: !!wc && canGoBack(wc),
      canGoForward: !!wc && canGoForward(wc),
    });
  }
  ui.send('zr:state', { activeId: activeIds.get(windowId) ?? null, tabs: windowTabs });
}

/** Опрос аудио/мьюта вкладок — динамик на вкладке (только при изменении). */
function startMediaTicker() {
  if (mediaTicker) return;
  mediaTicker = setInterval(() => {
    for (const tab of tabs.values()) {
      if (tab.sleeping || !tab.view) continue;
      const wc = tab.view.webContents;
      if (wc.isDestroyed()) continue;
      const audible = wc.isCurrentlyAudible();
      const muted = wc.audioMuted;
      if (audible !== tab.audible || muted !== tab.muted) {
        tab.audible = audible;
        tab.muted = muted;
        emitState(tab.windowId);
      }
    }
  }, MEDIA_POLL_MS);
}

function init() {
  // При изменении размеров окна/шапки пересчитываем геометрию активной вкладки.
  wm.on('relayout', ({ winId, bounds }) => {
    const tab = tabs.get(activeIds.get(winId));
    if (tab && tab.view) tab.view.setBounds(bounds);
  });
  // Окно закрылось — чистим его вкладки.
  wm.on('window-closed', ({ winId }) => {
    for (const [id, tab] of [...tabs.entries()]) {
      if (tab.windowId === winId) tabs.delete(id);
    }
    activeIds.delete(winId);
  });
  // Настройки (язык/тема/панель/сон и т.д.) уходят и на служебные страницы.
  settings.on('changed', (data) => sendToPages('zr:settings', data, { scheme: 'zirconium:' }));
  // Смена темы/стиля: перекрашиваем фон открытых вкладок, чтобы при
  // следующей навигации не было вспышки старого цвета.
  settings.on('changed', () => {
    const color = pageColor();
    for (const tab of tabs.values()) {
      if (!tab.view || tab.sleeping) continue;
      try {
        tab.view.setBackgroundColor(color);
      } catch {
        /* вкладка закрывается */
      }
    }
  });

  startSleepTicker();
  startMediaTicker();
}

/** Рассылка всем вкладкам (scheme — префикс URL: 'zirconium:' или 'zirconium://newtab'). */
function sendToPages(channel, payload, { scheme = null } = {}) {
  for (const tab of tabs.values()) {
    if (!tab.view) continue; // спящие вкладки обновятся при пробуждении
    const wc = tab.view.webContents;
    if (!wc || wc.isDestroyed()) continue;
    if (scheme && !(tab.url || '').startsWith(scheme)) continue;
    wc.send(channel, payload);
  }
}

/** Открыть окно Инкогнито (опционально — сразу с адресом, из контекстного меню). */
function openIncognitoWindow(url) {
  const record = wm.createIncognitoWindow();
  if (record) createTab(url || undefined, { windowId: record.id, activate: true });
  return record;
}

/** Активная вкладка окна. */
function getActiveTab(windowId) {
  return tabs.get(activeIds.get(windowId)) || null;
}

function getActiveTabId(windowId) {
  return activeIds.get(windowId) ?? null;
}

module.exports = {
  NEW_TAB_URL,
  INCOGNITO_NEW_TAB_URL,
  init,
  createTab,
  closeTab,
  activateTab,
  navigate,
  pageAction,
  setMediaState,
  showTabContextMenu,
  sleepTab,
  wakeTab,
  emitState,
  openIncognitoWindow,
  getActiveTab,
  getActiveTabId,
  sendToPages,
  undoCloseTab,
  findTabIdByWebContents,
};

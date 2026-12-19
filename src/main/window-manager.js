'use strict';

/**
 * WindowManager — окна браузера (обычные + Инкогнито) на BaseWindow.
 *
 * Каждое окно:
 *   - frameless BaseWindow с интерфейсом в одну компактную строку;
 *   - сверху WebContentsView интерфейса (шапка + опциональная панель
 *     закладок + инфопанели), снизу — активная вкладка (WebContentsView);
 *   - у окна Инкогнито — изолированная сессия в памяти
 *     (partition 'incognito-<timestamp>', без префикса persist:):
 *     куки, кэш и история полностью стираются при закрытии окна.
 *
 * Перетаскивание окна работает двумя механизмами:
 *   1) CSS-зоны -webkit-app-region: drag (нативный заголовок Chromium);
 *   2) ручной fallback в renderer (pointer capture + IPC
 *      zr:window-move-by) — включается там, где нативные drag-зоны
 *      не срабатывают в WebContentsView; при работающих CSS-зонах
 *      mousedown до страницы не доходит и fallback просто спит.
 *   Двойной клик по пустым зонам — развернуть/восстановить окно.
 *
 * Зоны окна не перекрываются: интерфейс сверху (высота chromeHeight),
 * страница снизу — z-order не конфликтует никогда.
 *
 * События 'relayout' ({winId, bounds}) — при изменении размера окна
 * и высоты шапки (renderer измеряет её сам и сообщает по IPC —
 * например, при появлении панели закладок или инфопанелей).
 * 'session-created' ({session}) — новая партиция Инкогнито: на неё
 * вешаются перехватчики (загрузки и т.п.).
 */

const path = require('path');
const fs = require('fs');
const { EventEmitter } = require('events');
const { BaseWindow, WebContentsView, session: electronSession } = require('electron');

const { configureSession, MAIN_PARTITION } = require('./session-policy');
const { handleSessionProtocols } = require('./ui-protocol');

const DEFAULT_CHROME_HEIGHT = 46; // шапка 44 + индикатор загрузки 2

/**
 * Иконка окна: сборочные .ico из build/ (Windows), с фолбэком на PNG
 * (некоторые Linux-окружения не любят ICO для BaseWindow).
 */
function windowIcon(isIncognito) {
  const ico = path.join(
    __dirname,
    '..',
    '..',
    'build',
    isIncognito ? 'incognito.ico' : 'icon.ico'
  );
  if (fs.existsSync(ico)) return ico;
  if (isIncognito) return path.join(__dirname, '..', 'renderer', 'assets', 'incognito.png');
  return path.join(__dirname, '..', '..', 'icon.png');
}

/**
 * Цвет фона интерфейса до первой отрисовки — под тему и стиль.
 * Предотвращает белую вспышку при открытии окна в светлой/тёмной теме.
 * Настройки подключаются лениво (без цикла зависимостей).
 */
function chromeColor(isIncognito) {
  try {
    const settings = require('./settings');
    const light = settings.effectiveTheme() === 'light';
    if (isIncognito) return light ? '#f8f9fa' : '#0d0e10';
    if (settings.get().uiStyle === 'classic') return light ? '#ffffff' : '#202124';
    return light ? '#f8f9fa' : '#111214';
  } catch {
    return isIncognito ? '#0d0e10' : '#111214';
  }
}

const emitter = new EventEmitter();
const records = new Map(); // id -> record
let mainRecord = null;
let nextWinId = 1;

function createWindow({ isIncognito = false } = {}) {
  const id = nextWinId++;
  const record = {
    id,
    isIncognito,
    partition: null, // заполняется для Инкогнито
    chromeHeight: DEFAULT_CHROME_HEIGHT,
    htmlFullscreen: false, // сайт (видео) в полноэкранном режиме — шапка скрыта
    win: null,
    uiView: null,
  };

  record.win = new BaseWindow({
    width: 1280,
    height: 820,
    minWidth: 640,
    minHeight: 480,
    show: false,
    frame: false, // без системной рамки — рисуем свою шапку
    title: isIncognito ? 'Zirconium — Инкогнито' : 'Zirconium',
    backgroundColor: isIncognito ? '#0d0e10' : '#111214',
    icon: windowIcon(isIncognito),
  });

  record.win.on('resize', () => relayout(record));
  record.win.on('maximize', () => sendWindowState(record));
  record.win.on('unmaximize', () => sendWindowState(record));
  record.win.on('enter-full-screen', () => {
    sendWindowState(record);
    emitter.emit('fullscreen-changed', { winId: record.id, fullscreen: true });
  });
  record.win.on('leave-full-screen', () => {
    sendWindowState(record);
    emitter.emit('fullscreen-changed', { winId: record.id, fullscreen: false });
  });
  record.win.on('closed', () => handleClose(record));

  record.uiView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, '..', '..', 'preload.js'),
      contextIsolation: true,
      // Свобода для локального интерфейса: без same-origin ограничений.
      webSecurity: false,
      // Интерфейс всех окон живёт в постоянной сессии — так же, как страницы:
      // единый набор протоколов и cookies для служебных запросов интерфейса.
      partition: MAIN_PARTITION,
    },
  });
  // Без белой вспышки при открытии окна (цвет под тему/стиль).
  // Electron 45: работает только view.setBackgroundColor — параметр
  // webPreferences.backgroundColor видами игнорируется, а устаревший
  // webContents.setBackgroundColor удалён.
  try {
    record.uiView.setBackgroundColor(chromeColor(isIncognito));
  } catch {
    /* цвет не критичен */
  }
  record.win.contentView.addChildView(record.uiView);
  record.uiView.webContents.loadURL(
    isIncognito ? 'zr://ui/index.html?incognito=1' : 'zr://ui/index.html'
  );

  // Показываем окно, когда интерфейс отрисован (со страховочным таймером).
  const show = () => {
    if (record.win && !record.win.isVisible()) record.win.show();
  };
  record.uiView.webContents.once('did-finish-load', () => {
    console.log(`[zirconium] окно #${id}${isIncognito ? ' (Инкогнито)' : ''}: интерфейс загружен`);
    relayout(record);
    show();
  });
  setTimeout(show, 2500);

  // Падение рендера шапки не должно оставлять окно без интерфейса:
  // перезагружаем интерфейс (состояние придёт по IPC заново).
  record.uiView.webContents.on('render-process-gone', (_e, details) => {
    if (details.reason === 'clean-exit') return;
    console.warn(`[zirconium] рендер интерфейса #${id} упал (${details.reason}) — перезагрузка`);
    const target = isIncognito ? 'zr://ui/index.html?incognito=1' : 'zr://ui/index.html';
    record.uiView.webContents.loadURL(target).catch(() => {});
  });

  records.set(id, record);
  relayout(record);
  return record;
}

function handleClose(record) {
  records.delete(record.id);
  if (record.isIncognito && record.incognitoSession) {
    // Инкогнито: вытираем всё, что могло остаться в изолированной сессии.
    try {
      record.incognitoSession.clearStorageData().catch(() => {});
      record.incognitoSession.clearCache().catch(() => {});
    } catch {
      /* сессия уже могла освободиться */
    }
  }
  emitter.emit('window-closed', { winId: record.id, isIncognito: record.isIncognito });
}

function createMainWindow() {
  mainRecord = createWindow({ isIncognito: false });
  return mainRecord;
}

function createIncognitoWindow() {
  // Своя изолированная сессия в памяти на каждое окно Инкогнито:
  // partition без префикса persist: — данные живут только в ОЗУ.
  const partition = `incognito-${Date.now()}`;
  const incognitoSession = electronSession.fromPartition(partition);
  configureSession(incognitoSession);       // те же политики свободы (UA, медиа, CSP)
  handleSessionProtocols(incognitoSession); // служебные страницы работают и в Инкогнито
  emitter.emit('session-created', { session: incognitoSession }); // хуки загрузок и т.п.
  const record = createWindow({ isIncognito: true });
  record.partition = partition;
  record.incognitoSession = incognitoSession;
  console.log(`[zirconium] окно Инкогнито #${record.id} (partition: ${partition})`);
  return record;
}

function relayout(record) {
  if (!record.win || !record.uiView) return;
  const [w, h] = record.win.getContentSize();

  // Сайт в полноэкранном режиме (видео на весь экран): интерфейс
  // полностью уходит, страница занимает всё окно — как в больших
  // браузерах (иначе верхняя строка браузера висела над видео YouTube).
  if (record.htmlFullscreen) {
    record.uiView.setBounds({ x: 0, y: 0, width: w, height: 0 });
    emitter.emit('relayout', { winId: record.id, bounds: { x: 0, y: 0, width: w, height: h } });
    return;
  }

  record.uiView.setBounds({ x: 0, y: 0, width: w, height: record.chromeHeight });
  const bounds = {
    x: 0,
    y: record.chromeHeight,
    width: w,
    height: Math.max(0, h - record.chromeHeight),
  };
  emitter.emit('relayout', { winId: record.id, bounds });
}

/**
 * Сайт включил (on=true) / выключил полноэкранный режим видео
 * (Element.requestFullscreen): интерфейс браузера скрывается, активная
 * страница разворачивается на всё окно. Вызывается из tab-manager
 * по событиям webContents enter/leave-html-full-screen.
 */
function setHtmlFullscreen(winId, on) {
  const record = records.get(winId);
  if (!record || !record.win || !record.uiView) return;
  const next = !!on;
  if (record.htmlFullscreen === next) return;
  record.htmlFullscreen = next;
  try {
    record.uiView.setVisible(!next);
  } catch {
    /* окно могло закрыться */
  }
  relayout(record);
  emitter.emit('html-fullscreen-changed', { winId, fullscreen: next });
}

/** Renderer измеряет фактическую высоту шапки и присылает её по IPC. */
function setChromeHeight(sender, height) {
  const record = getBySender(sender);
  if (!record) return;
  const value = Number(height);
  if (!Number.isFinite(value) || value <= 0) return;
  if (Math.abs(value - record.chromeHeight) < 0.5) return;
  record.chromeHeight = value;
  relayout(record);
}

/** Границы зоны страницы (для tab-manager и popup'ов расширений). */
function getPageBounds(winId) {
  const record = records.get(winId);
  if (!record || !record.win) return { x: 0, y: 0, width: 0, height: 0 };
  const [w, h] = record.win.getContentSize();
  if (record.htmlFullscreen) return { x: 0, y: 0, width: w, height: h };
  return {
    x: 0,
    y: record.chromeHeight,
    width: w,
    height: Math.max(0, h - record.chromeHeight),
  };
}

function sendWindowState(record) {
  const ui = record.uiView && record.uiView.webContents;
  if (!ui || !record.win) return;
  ui.send('zr:window-state', {
    maximized: record.win.isMaximized(),
    fullscreen: record.win.isFullScreen(),
  });
}

/** Рассылка всем открытым окнам (настройки, закладки и т.п.). */
function sendToAllWindows(channel, payload) {
  for (const record of records.values()) {
    const ui = record.uiView && record.uiView.webContents;
    if (ui && !ui.isDestroyed()) ui.send(channel, payload);
  }
}

function focusMainWindow() {
  if (mainRecord && mainRecord.win) {
    if (mainRecord.win.isMinimized()) mainRecord.win.restore();
    mainRecord.win.focus();
  }
}

function windowControl(record, action) {
  if (!record || !record.win) return;
  if (action === 'minimize') {
    record.win.minimize();
  } else if (action === 'toggle-maximize') {
    if (record.win.isMaximized()) record.win.unmaximize();
    else record.win.maximize();
  } else if (action === 'close') {
    record.win.close();
  }
}

/**
 * Ручное перетаскивание окна (fallback для мест, где CSS drag-зоны
 * не срабатывают в WebContentsView): renderer присылает дельты курсора.
 * Первая дельта в развёрнутом окне — сначала восстанавливаем окно.
 */
let dragging = false;
function moveWindowBy(sender, dx, dy) {
  const record = getBySender(sender);
  if (!record || !record.win || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
  if (!dragging) {
    dragging = true;
    if (record.win.isMaximized() || record.win.isFullScreen()) {
      record.win.unmaximize();
      record.win.setFullScreen(false);
    }
  }
  const [x, y] = record.win.getPosition();
  record.win.setPosition(x + Math.round(dx), y + Math.round(dy));
}

function endWindowDrag(sender) {
  dragging = false;
}

/** Окно, которому принадлежит sender — интерфейс ИЛИ попап этого окна. */
function getBySender(sender) {
  if (!sender) return null;
  for (const record of records.values()) {
    const ui = record.uiView && record.uiView.webContents;
    if (ui && ui.id === sender.id) return record;
  }
  // Попапы (меню ⋮, загрузки, расширения) — дочерние виды окна:
  // их webContents тоже должен находить sender (zr:new-tab и т.п.).
  return getByWebContentsId(sender.id);
}

/**
 * Окно, в котором лежит webContents с данным id (интерфейс, вкладка,
 * popup расширения, полка загрузок). Ищем по дочерним видам окна.
 */
function getByWebContentsId(wcId) {
  for (const record of records.values()) {
    if (!record.win) continue;
    const children = record.win.contentView.children || [];
    for (const view of children) {
      if (view.webContents && view.webContents.id === wcId) return record;
    }
  }
  return null;
}

function getRecord(winId) {
  return records.get(winId) || null;
}
function getUI(winId) {
  const record = records.get(winId);
  return record && record.uiView ? record.uiView.webContents : null;
}
function getWin(winId) {
  const record = records.get(winId);
  return record ? record.win : null;
}
function getAll() {
  return [...records.values()];
}
function getMainWindow() {
  // первое обычное окно — «главное» (для расширений и прочих корней)
  if (mainRecord && !mainRecord.win.isDestroyed()) return mainRecord;
  const anyMain = [...records.values()].find((r) => !r.isIncognito && !r.win.isDestroyed());
  return anyMain || null;
}

/** Окно в фокусе (обычное или Инкогнито) — для chrome.tabs.create. */
function getFocusedWindow() {
  for (const record of records.values()) {
    if (!record.win.isDestroyed() && record.win.isFocused()) return record;
  }
  return getMainWindow();
}

function on(event, listener) {
  emitter.on(event, listener);
}
function toggleFullscreen(winId) {
  const record = records.get(winId);
  if (record && record.win) record.win.setFullScreen(!record.win.isFullScreen());
}
function isMaximized(record) {
  return !!(record && record.win && record.win.isMaximized());
}
function isFullscreen(record) {
  return !!(record && record.win && record.win.isFullScreen());
}

module.exports = {
  createMainWindow,
  createIncognitoWindow,
  getRecord,
  getUI,
  getWin,
  getAll,
  getMainWindow,
  getBySender,
  getByWebContentsId,
  focusMainWindow,
  windowControl,
  moveWindowBy,
  endWindowDrag,
  setChromeHeight,
  setHtmlFullscreen,
  getPageBounds,
  sendWindowState,
  sendToAllWindows,
  toggleFullscreen,
  isMaximized,
  isFullscreen,
  getFocusedWindow,
  on,
};

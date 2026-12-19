'use strict';

/**
 * Notifications — уведомления Zirconium в фирменном MD3-стиле.
 *
 * Каждое уведомление — отдельный WebContentsView (zr://ui/toast.html),
 * который добавляется в contentView окна ПОСЛЕДНИМ и потому рисуется
 * поверх всего: и поверх активной страницы, и поверх шапки, и даже
 * поверх видео в полноэкранном режиме (HTML fullscreen).
 *
 * События, о которых сообщаем:
 *   - полноэкранный режим окна (F11) — «Полноэкранный режим», подсказка F11;
 *   - полноэкранное видео (HTML fullscreen) — подсказка Esc;
 *   - сайт захватил курсор (Pointer Lock API) — тутор «Esc вернёт курсор»;
 *   - загрузка завершена / прервана.
 *
 * Тосты НЕ забирают фокус ввода (не вызываем focus()) — клавиатура
 * остаётся у страницы; клик по тосту закрывает его раньше времени.
 * Несколько уведомлений в окне складываются стопкой сверху вниз.
 */

const path = require('path');
const { WebContentsView } = require('electron');
const wm = require('./window-manager');
const i18n = require('./i18n');

const TOAST_W = 380;
const TOAST_H = 64;
const GAP = 10;
const MARGIN_TOP = 12;
const MARGIN_TOP_FULLSCREEN = 18;
const AUTO_CLOSE_MS = 4600;
const MAX_PER_WINDOW = 3;

// winId -> [ { view, timer } ]
const stacks = new Map();

// webContents.id -> данные тоста (pull-API для страницы: на случай, если
// push-событие zr:toast-data ушло раньше подписки в renderer)
const pendingData = new Map();

function lang() {
  return i18n.payload().lang;
}

function tr(key, params) {
  return i18n.t(lang(), key, params);
}

/** Свернуть тост при клике — страница toast.html шлёт zr:toast-close. */
function closeBySender(sender) {
  if (!sender) return;
  for (const [winId, list] of stacks.entries()) {
    for (let i = 0; i < list.length; i++) {
      if (list[i].view.webContents === sender) {
        destroyToast(winId, i);
        return;
      }
    }
  }
}

function destroyToast(winId, index) {
  const list = stacks.get(winId);
  if (!list) return;
  const item = list[index];
  if (!item) return;
  list.splice(index, 1);
  if (item.timer) clearTimeout(item.timer);
  const record = wm.getRecord(winId);
  if (record && record.win && !record.win.isDestroyed()) {
    try {
      record.win.contentView.removeChildView(item.view);
    } catch {
      /* окно могло закрыться */
    }
  }
  try {
    pendingData.delete(item.view.webContents.id);
  } catch {
    /* webContents уже завершён */
  }
  try {
    if (!item.view.webContents.isDestroyed()) item.view.webContents.destroy();
  } catch {
    /* webContents уже завершён */
  }
  layoutStack(winId);
}

function closeAll(winId) {
  const list = stacks.get(winId);
  if (!list) return;
  for (let i = list.length - 1; i >= 0; i--) destroyToast(winId, i);
}

/** Пересчитать позиции тостов стопки (после закрытия любого из них). */
function layoutStack(winId) {
  const list = stacks.get(winId);
  const record = wm.getRecord(winId);
  if (!list || !record || !record.win) return;
  const [w] = record.win.getContentSize();
  const top = record.htmlFullscreen ? MARGIN_TOP_FULLSCREEN : record.chromeHeight + 8;
  list.forEach((item, i) => {
    try {
      item.view.setBounds({
        x: Math.max(MARGIN_TOP, Math.round(w / 2 - TOAST_W / 2)),
        y: top + i * (TOAST_H + GAP),
        width: TOAST_W,
        height: TOAST_H,
      });
    } catch {
      /* окно могло закрыться */
    }
  });
}

/**
 * Показать уведомление.
 * @param {number} winId  окно (тосты привязаны к окну)
 * @param {object} opts   { kind, title, hint }
 *   kind: 'fullscreen' | 'pointer' | 'download' | 'error' | 'info'
 */
function notify(winId, { kind = 'info', title, hint = '' }) {
  const record = wm.getRecord(winId);
  if (!record || !record.win || record.win.isDestroyed()) return;

  let list = stacks.get(winId);
  if (!list) {
    list = [];
    stacks.set(winId, list);
  }
  // старые тосты уходят первыми — максимум MAX_PER_WINDOW на окно
  while (list.length >= MAX_PER_WINDOW) destroyToast(winId, 0);

  const view = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, '..', '..', 'preload.js'),
      contextIsolation: true,
      webSecurity: false,
    },
  });
  try {
    view.webContents.setBackgroundColor('#00000000');
  } catch {
    /* прозрачность не критична */
  }
  try {
    if (typeof view.setBorderRadius === 'function') view.setBorderRadius(16);
  } catch {
    /* старые Electron без setBorderRadius */
  }

  record.win.contentView.addChildView(view); // последним = поверх всего
  const item = { view, timer: null };
  list.push(item);
  layoutStack(winId);

  // Тост не должен ловить фокус: клики работают, клавиатура остаётся у страницы.
  view.webContents.once('did-finish-load', () => {
    try {
      view.webContents.send('zr:toast-data', { kind, title, hint });
    } catch {
      /* тост уже закрылся */
    }
  });
  view.webContents.on('render-process-gone', () => destroyToast(winId, list.indexOf(item)));

  view.webContents
    .loadURL('zr://ui/toast.html')
    .catch(() => destroyToast(winId, list.indexOf(item)));

  try {
    pendingData.set(view.webContents.id, { kind, title, hint });
  } catch {
    /* webContents уже завершён */
  }

  item.timer = setTimeout(() => {
    const idx = list.indexOf(item);
    if (idx >= 0) destroyToast(winId, idx);
  }, AUTO_CLOSE_MS);
}

// ---------- готовые события ----------

/** F11 — полноэкранный режим окна (показываем только при входе). */
function notifyWindowFullscreen(winId) {
  notify(winId, {
    kind: 'fullscreen',
    title: tr('notify.fullscreenOn'),
    hint: tr('notify.fullscreenHint'),
  });
}

/** Видео ушло на весь экран (HTML fullscreen) — подсказка Esc. */
function notifyHtmlFullscreen(winId) {
  notify(winId, {
    kind: 'fullscreen',
    title: tr('notify.videoFullscreenOn'),
    hint: tr('notify.videoFullscreenHint'),
  });
}

/** Сайт захватил курсор (Pointer Lock) — тутор, как вернуть курсор. */
function notifyPointerLock(winId) {
  notify(winId, {
    kind: 'pointer',
    title: tr('notify.pointerLock'),
    hint: tr('notify.pointerLockHint'),
  });
}

/** Загрузка завершена (state: 'completed' | 'interrupted'). */
function notifyDownload(winId, { filename, state }) {
  const done = state !== 'interrupted';
  notify(winId, {
    kind: done ? 'download' : 'error',
    title: `${tr(done ? 'notify.downloadDone' : 'notify.downloadFailed')} — ${filename}`,
  });
}

function init() {
  // Вход в полноэкранный режим окна (F11) — уведомляем один раз.
  wm.on('fullscreen-changed', ({ winId, fullscreen }) => {
    if (fullscreen) notifyWindowFullscreen(winId);
  });
  // Геометрия стопки следует за окном и шапкой.
  wm.on('relayout', ({ winId }) => layoutStack(winId));
  wm.on('html-fullscreen-changed', ({ winId }) => layoutStack(winId));
  wm.on('window-closed', ({ winId }) => closeAll(winId));
}

/** Pull-данные тоста для его страницы (zr:toast-data-get). */
function payloadFor(sender) {
  if (!sender) return null;
  return pendingData.get(sender.id) || null;
}

module.exports = {
  init,
  notify,
  notifyWindowFullscreen,
  notifyHtmlFullscreen,
  notifyPointerLock,
  notifyDownload,
  closeBySender,
  payloadFor,
};

'use strict';

/**
 * Notifications — уведомления Zirconium в фирменном MD3-стиле.
 *
 * ОДИН WebContentsView на окно (zr://ui/toast.html), который добавляется
 * в contentView окна ПОСЛЕДНИМ и потому рисуется поверх всего: и поверх
 * активной страницы, и поверх шапки, и даже поверх видео в полноэкранном
 * режиме (HTML fullscreen).
 *
 * RAM: вид создаётся один раз и переиспользуется (прячется/показывается),
 * а не создаётся на каждое уведомление — раньше каждый тост поднимал
 * собственный рендерер-процесс (~50–100 МБ ОЗУ на время показа).
 * Новое уведомление заменяет содержимое текущего тоста (как в Chrome).
 *
 * События, о которых сообщаем:
 *   - полноэкранный режим окна (F11) — «Полноэкранный режим», подсказка F11;
 *   - полноэкранное видео (HTML fullscreen) — подсказка Esc;
 *   - сайт захватил курсор (Pointer Lock API) — тутор «Esc вернёт курсор»;
 *   - загрузка завершена / прервана.
 *
 * Тосты НЕ забирают фокус ввода (не вызываем focus()) — клавиатура
 * остаётся у страницы; клик по тосту закрывает его раньше времени.
 */

const path = require('path');
const { WebContentsView } = require('electron');
const wm = require('./window-manager');
const i18n = require('./i18n');
const popupLayer = require('./popup-layer');

const TOAST_W = 380;
const TOAST_H = 64;
const MARGIN_TOP = 12;
const MARGIN_TOP_FULLSCREEN = 18;
const AUTO_CLOSE_MS = 4600;

// winId -> { view, timer, data, ready, visible }
const slots = new Map();

function lang() {
  return i18n.payload().lang;
}

function tr(key, params) {
  return i18n.t(lang(), key, params);
}

/** Слот тоста окна: вид создаётся один раз и живёт до закрытия окна. */
function ensureSlot(winId) {
  const record = wm.getRecord(winId);
  if (!record || !record.win || record.win.isDestroyed()) return null;
  let slot = slots.get(winId);
  if (slot && (!slot.view || slot.view.webContents.isDestroyed())) {
    destroyView(winId);
    slot = null;
  }
  if (slot) return slot;

  const view = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, '..', '..', 'preload.js'),
      contextIsolation: true,
      webSecurity: false,
    },
  });
  // Тост прозрачен: скругление делает сам вид.
  // Electron 45: прозрачный фон ставится методом view.setBackgroundColor
  // (webContents.setBackgroundColor удалён — старый код молча падал,
  // и тост вспыхивал белым прямоугольником).
  try {
    view.setBackgroundColor('#00000000');
  } catch {
    /* прозрачность не критична */
  }
  try {
    // Скругление тоста — из дизайн-настроек (ползунок «Скругление»);
    // 0 = строго прямоугольный тост, как popup'ы расширений.
    const r = Math.max(8, popupLayer.panelRadius());
    if (typeof view.setBorderRadius === 'function') view.setBorderRadius(r);
  } catch {
    /* старые Electron без setBorderRadius */
  }

  const item = { view, timer: null, data: null, ready: false, visible: false };
  slots.set(winId, item);

  record.win.contentView.addChildView(view); // последним = поверх всего
  view.setVisible(false);

  // Данные уезжают на страницу сразу после загрузки; пока страница не
  // готова — храним в слоте (pull-API toast.html подхватит их сам).
  view.webContents.once('did-finish-load', () => {
    item.ready = true;
    if (item.data) send(winId);
  });
  view.webContents.on('render-process-gone', () => {
    // вид умер — пересоздадим лениво при следующем уведомлении
    destroyView(winId);
  });
  view.webContents
    .loadURL('zr://ui/toast.html')
    .catch(() => {
      console.warn('[zirconium] toast: страница тоста не загрузилась');
    });
  return item;
}

/** Отправить содержимое текущего тоста в страницу вида. */
function send(winId) {
  const item = slots.get(winId);
  if (!item || !item.data) return;
  try {
    item.view.webContents.send('zr:toast-data', item.data);
  } catch {
    /* тост уже закрылся */
  }
}

/** Свернуть тост при клике — страница toast.html шлёт zr:toast-close. */
function closeBySender(sender) {
  if (!sender) return;
  for (const [winId, item] of slots.entries()) {
    if (item.view && item.view.webContents === sender) {
      hide(winId);
      return;
    }
  }
}

function hide(winId) {
  const item = slots.get(winId);
  if (!item) return;
  if (item.timer) clearTimeout(item.timer);
  item.timer = null;
  item.visible = false;
  item.data = null;
  try {
    if (!item.view.webContents.isDestroyed()) item.view.setVisible(false);
  } catch {
    /* окно могло закрыться */
  }
}

/** Уничтожить вид тоста (окно закрылось/рендерер упал). */
function destroyView(winId) {
  const item = slots.get(winId);
  if (!item) return;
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
    if (!item.view.webContents.isDestroyed()) item.view.webContents.destroy();
  } catch {
    /* webContents уже завершён */
  }
  slots.delete(winId);
}

/** Позиция тоста: по центру сверху (под шапкой или над видео). */
function place(winId) {
  const item = slots.get(winId);
  const record = wm.getRecord(winId);
  if (!item || !record || !record.win) return;
  const [w] = record.win.getContentSize();
  const top = record.htmlFullscreen ? MARGIN_TOP_FULLSCREEN : record.chromeHeight + 8;
  try {
    item.view.setBounds({
      x: Math.max(MARGIN_TOP, Math.round(w / 2 - TOAST_W / 2)),
      y: top,
      width: TOAST_W,
      height: TOAST_H,
    });
  } catch {
    /* окно могло закрыться */
  }
}

/** Показать уведомление.
 * @param {number} winId  окно (тосты привязаны к окну)
 * @param {object} opts   { kind, title, hint }
 *   kind: 'fullscreen' | 'pointer' | 'download' | 'error' | 'info'
 */
function notify(winId, { kind = 'info', title, hint = '' }) {
  const item = ensureSlot(winId);
  if (!item) return;

  item.data = { kind, title, hint };
  place(winId);
  try {
    item.view.setVisible(true);
    item.visible = true;
  } catch {
    /* окно закрылось */
  }
  if (item.ready) send(winId);

  if (item.timer) clearTimeout(item.timer);
  item.timer = setTimeout(() => hide(winId), AUTO_CLOSE_MS);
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

/** Поверх вкладок, созданных ПОЗЛЕ тоста: пере-добавляем вид последним
 *  (последний дочерний вид рисуется поверх — как popup-layer.refloat). */
function refloat(winId) {
  const item = slots.get(winId);
  if (!item || !item.view) return;
  const record = wm.getRecord(winId);
  if (!record || !record.win || record.win.isDestroyed()) return;
  try {
    record.win.contentView.removeChildView(item.view);
  } catch {
    /* вид не был дочерним */
  }
  try {
    record.win.contentView.addChildView(item.view); // последним = поверх
  } catch {
    /* окно закрылось */
  }
}

function init() {
  // Вход в полноэкранный режим окна (F11) — уведомляем один раз.
  wm.on('fullscreen-changed', ({ winId, fullscreen }) => {
    if (fullscreen) notifyWindowFullscreen(winId);
  });
  // Геометрия тоста следует за окном и шапкой.
  wm.on('relayout', ({ winId }) => {
    if (slots.has(winId)) place(winId);
  });
  wm.on('html-fullscreen-changed', ({ winId }) => {
    if (slots.has(winId)) place(winId);
  });
  wm.on('window-closed', ({ winId }) => destroyView(winId));
}

/** Pull-данные тоста для его страницы (zr:toast-data-get). */
function payloadFor(sender) {
  if (!sender) return null;
  for (const item of slots.values()) {
    if (item.view && item.view.webContents === sender) return item.data || null;
  }
  return null;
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
  refloat,
};

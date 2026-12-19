'use strict';

/**
 * PopupLayer — единый слой всплывающих элементов браузера.
 *
 * Архитектурное решение проблемы обрезки меню/поповеров активным
 * WebContentsView страницы: любое выпадающее меню (главное меню ⋮,
 * загрузки, popup расширения) рендерится в ОТДЕЛЬНОМ
 * WebContentsView, который добавляется в contentView окна ПОСЛЕДНИМ
 * и всегда держится поверх вкладок и интерфейса.
 *
 * Гарантия верхнего слоя:
 *   - при добавлении новой вкладки (createTab/wakeTab) tab-manager
 *     вызывает refloat(winId): слой попапа пере-добавляется в конец
 *     contentView (в Electron последний добавленный WebContentsView
 *     всегда рисуется поверх остальных);
 *   - при изменении размеров окна попап пересчитывает свои границы.
 *
 * Закрытие: повторный клик по кнопке (toggle), клик мимо (потеря
 * фокуса), Escape внутри попапа, команда zr:close-popup.
 *
 * Один поповер на окно: открытие нового закрывает предыдущий
 * (как в больших браузерах).
 */

const path = require('path');
const { WebContentsView } = require('electron');
const wm = require('./window-manager');

// winId -> { key, view, place(view, record, size), size }
const open = new Map();

function close(winId) {
  const current = open.get(winId);
  if (!current) return;
  open.delete(winId);
  const record = wm.getRecord(winId);
  if (record && record.win && !record.win.isDestroyed()) {
    try {
      record.win.contentView.removeChildView(current.view);
    } catch {
      /* окно могло закрыться */
    }
  }
  try {
    if (!current.view.webContents.isDestroyed()) current.view.webContents.destroy();
  } catch {
    /* webContents мог уже завершиться */
  }
}

/** Закрыть попап, если открыт именно этот ключ. */
function closeKey(winId, key) {
  const current = open.get(winId);
  if (current && current.key === key) close(winId);
}

/** Закрыть попапы во всех окнах, чей ключ начинается с prefix. */
function closeAllByKeyPrefix(prefix) {
  for (const [winId, current] of [...open.entries()]) {
    if (typeof current.key === 'string' && current.key.startsWith(prefix)) close(winId);
  }
}

/** Закрыть попап по webContents отправителя (самозакрытие страницы). */
function closeBySender(sender) {
  if (!sender) return;
  for (const [winId, current] of open.entries()) {
    if (current.view.webContents === sender) {
      close(winId);
      return;
    }
  }
}

/** Пере-добавить слой попапа последним — поверх новых вкладок. */
function refloat(winId) {
  const current = open.get(winId);
  if (!current) return;
  const record = wm.getRecord(winId);
  if (!record || !record.win || record.win.isDestroyed()) return;
  try {
    record.win.contentView.removeChildView(current.view);
  } catch {
    /* вид не был дочерним — просто добавим */
  }
  try {
    record.win.contentView.addChildView(current.view); // последним = поверх
  } catch {
    /* окно закрылось */
  }
}

function layout(winId) {
  const current = open.get(winId);
  const record = wm.getRecord(winId);
  if (!current || !record || !record.win) return;
  const size = record.win.getContentSize();
  try {
    current.place(current.view, record, size);
  } catch {
    /* окно могло закрыться */
  }
}

/**
 * Общая геометрия «панель под шапкой у якоря»:
 * по центру anchorX, ограничение краями окна.
 */
function placeUnderHeader(view, record, [w, h], { anchorX, width, height, align = 'center', margin = 8, offset = 4 }) {
  const maxH = Math.max(120, h - record.chromeHeight - offset - margin);
  const viewH = Math.min(height, maxH);
  let x;
  if (align === 'right') {
    x = Math.max(margin, Math.min((anchorX != null ? anchorX : w - margin) - width, w - width - margin));
  } else {
    x = Math.max(margin, Math.min((anchorX != null ? anchorX : w / 2) - width / 2, w - width - margin));
  }
  view.setBounds({ x, y: record.chromeHeight + offset, width, height: viewH });
}

/**
 * Открыть попап (закрыв предыдущий) или вернуть false.
 * @param {object} opts
 *   key     уникальный ключ ('menu' | 'downloads' | 'ext:<id>')
 *   url     страница попапа (zr://ui/…)
 *   place   функция раскладки (см. placeUnderHeader)
 *   backgroundColor цвет подложки (тема)
 *   radius  скругление WebContentsView
 *   onLoaded(viewWebContents) — после загрузки (фокус и т.п.)
 */
function openPopup(winId, { key, url, place, backgroundColor = null, radius = 14, onLoaded }) {
  close(winId);
  const record = wm.getRecord(winId);
  if (!record || !record.win) return false;

  const view = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, '..', '..', 'preload.js'),
      contextIsolation: true,
      webSecurity: false,
    },
  });
  try {
    view.webContents.setBackgroundColor(backgroundColor || panelColor());
  } catch {
    /* цвет не критичен */
  }
  try {
    if (typeof view.setBorderRadius === 'function') view.setBorderRadius(radius);
  } catch {
    /* старые Electron без setBorderRadius — просто без скругления */
  }

  record.win.contentView.addChildView(view); // последним — поверх страницы
  open.set(winId, { key, view, place });

  const size = record.win.getContentSize();
  place(view, record, size);

  // Клик мимо попапа уводит фокус — закрываем (кроме возврата фокуса).
  view.webContents.on('blur', () => {
    setTimeout(() => {
      const cur = open.get(winId);
      if (!cur || cur.view !== view) return;
      const wc = view.webContents;
      if (!wc.isDestroyed() && !wc.isFocused() && !wc.isDevToolsFocused()) close(winId);
    }, 140);
  });

  view.webContents.once('did-finish-load', () => {
    const cur = open.get(winId);
    if (cur && cur.view === view) {
      if (onLoaded) onLoaded(view.webContents);
      view.webContents.focus();
    }
  });

  view.webContents.loadURL(url).catch((err) => {
    console.warn(`[zirconium] popup (${key}): ${err.message}`);
    close(winId);
  });
  return true;
}

/** Toggle: тот же ключ — закрыть; другой/нет — открыть. */
function togglePopup(winId, { key, ...rest }) {
  const current = open.get(winId);
  if (current && current.key === key) {
    close(winId);
    return false;
  }
  return openPopup(winId, { key, ...rest });
}

/** Открыт ли попап с данным ключом. */
function isOpen(winId, key) {
  const current = open.get(winId);
  return !!current && current.key === key;
}

/** Рассылка всем открытым попапам (состояние AdBlock, настройки). */
function broadcast(channel, payload) {
  for (const current of open.values()) {
    try {
      const wc = current.view.webContents;
      if (wc && !wc.isDestroyed()) wc.send(channel, payload);
    } catch {
      /* попап закрывается */
    }
  }
}

/** Цвет подложки попапов под текущую тему (до первой отрисовки страницы). */
function panelColor() {
  try {
    // ленивое подключение: settings → popup-layer (broadcast), цикл разорван
    const settings = require('./settings');
    const s = settings.get();
    const theme = settings.effectiveTheme();
    if (theme === 'light') return s.uiStyle === 'classic' ? '#e8eaed' : '#e2e5ec';
    return s.uiStyle === 'classic' ? '#323336' : '#24262b';
  } catch {
    /* настройки ещё не готовы — тёмная подложка по умолчанию */
    return '#24262b';
  }
}

function init() {
  // Окно изменило размер — попап следует за шапкой.
  wm.on('relayout', ({ winId }) => {
    if (open.has(winId)) layout(winId);
  });
  wm.on('window-closed', ({ winId }) => close(winId));
  // Сайт ушёл в полноэкранный режим (видео) — поповеры над ним не висят.
  wm.on('html-fullscreen-changed', ({ winId, fullscreen }) => {
    if (fullscreen) close(winId);
  });
}

module.exports = {
  init,
  openPopup,
  togglePopup,
  close,
  closeKey,
  closeAllByKeyPrefix,
  closeBySender,
  refloat,
  layout,
  isOpen,
  broadcast,
  placeUnderHeader,
  panelColor,
};

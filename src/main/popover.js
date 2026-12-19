'use strict';

/**
 * Popover — универсальные поповеры, «прилипающие» под шапкой у якорной
 * кнопки (панель загрузок, щит AdBlock). Один поповер на окно.
 *
 * Этап 5: поповеры живут в общем слое popup-layer — отдельном
 * WebContentsView, который всегда добавляется ПОСЛЕДНИМ в contentView
 * окна и потому рисуется поверх любой открытой страницы (раньше
 * поповер мог перекрываться вкладкой, добавленной позже).
 *
 * Открытие того же ключа — закрытие (toggle). Клик мимо (потеря
 * фокуса), изменение размеров окна, закрытие окна — поповер
 * закрывается/двигается.
 */

const popupLayer = require('./popup-layer');

const POPOVER_W = 400;
const POPOVER_H = 460;

/**
 * Открыть/закрыть поповер.
 * @param {number} winId окно
 * @param {string} key ключ ('downloads', 'shield', …)
 * @param {string} url страница поповера (zr://ui/…)
 * @param {number} anchorX центр по X (кнопка в шапке)
 * @param {object} size {width, height}
 */
function toggle(winId, key, url, anchorX, { width = POPOVER_W, height = POPOVER_H } = {}) {
  return popupLayer.togglePopup(winId, {
    key,
    url,
    width,
    height,
    anchorX,
    place: (view, record, size) =>
      popupLayer.placeUnderHeader(view, record, size, { anchorX, width, height }),
  });
}

function close(winId) {
  popupLayer.close(winId);
}

function closeKey(winId, key) {
  popupLayer.closeKey(winId, key);
}

function isOpen(winId, key) {
  return popupLayer.isOpen(winId, key);
}

function init() {
  // Подписки relayout/window-closed делает popup-layer.
}

module.exports = { init, toggle, close, closeKey, isOpen };

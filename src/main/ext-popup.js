'use strict';

/**
 * ExtPopup — всплывающие окна расширений (action.default_popup).
 *
 * Этап 5: popup расширения рендерится в общем слое popup-layer —
 * отдельным WebContentsView, который всегда поверх страницы вкладки
 * (раньше новая вкладка могла перекрыть popup расширения).
 * По горизонтали — по центру кнопки расширения в шапке.
 *
 * Загружается по chrome-extension://<id>/<popup> в обычной сессии
 * (там зарегистрированы расширения), поэтому работают chrome.*-API.
 *
 * Закрывается: повторным кликом по кнопке, кликом вне popup (потеря
 * фокуса), при закрытии своего окна.
 */

const popupLayer = require('./popup-layer');
const { getPopupUrl } = require('./extensions-loader');

const POPUP_WIDTH = 380;
const POPUP_MAX_HEIGHT = 560;

function toggleForWindow(winId, extId, anchorX) {
  const url = getPopupUrl(extId);
  if (!url) return false;
  return popupLayer.togglePopup(winId, {
    key: `ext:${extId}`,
    url,
    width: POPUP_WIDTH,
    height: POPUP_MAX_HEIGHT,
    anchorX,
    radius: 12,
    place: (view, record, size) => {
      const [w, h] = size;
      const height = Math.min(POPUP_MAX_HEIGHT, Math.max(220, h - record.chromeHeight - 8));
      const x = Math.max(8, Math.min(anchorX - POPUP_WIDTH / 2, w - POPUP_WIDTH - 8));
      view.setBounds({ x, y: record.chromeHeight, width: POPUP_WIDTH, height });
    },
  });
}

function close() {
  // Слой общий на все окна: закрываем popup-ы расширений везде.
  popupLayer.closeAllByKeyPrefix('ext:');
}

/** Открытый popup (для служебных целей: тесты, будущие плагины). */
function getOpenPopup() {
  return null; // слой хранит виды в popup-layer; совместимость интерфейса
}

module.exports = { init: () => {}, toggleForWindow, close, getOpenPopup };

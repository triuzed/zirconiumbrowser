'use strict';

/**
 * ExtPopup — всплывающие окна расширений (action.default_popup).
 *
 * Этап 5: popup расширения рендерится в общем слое popup-layer —
 * отдельным WebContentsView, который всегда поверх страницы вкладки
 * (раньше новая вкладка могла перекрыть popup расширения).
 * По горизонтали — по центру кнопки расширения в шапке.
 *
 * ВАЖНО (фикс «popup не открывается, мерцает и закрывается»): popup
 * обязан жить в ТОЙ ЖЕ сессии, в которую загружены расширения
 * (persist:zirconium-main) — только в ней работают адреса
 * chrome-extension://. Раньше вид создавался в default-сессии, загрузка
 * падала с ERR_BLOCKED_BY_CLIENT и popup мгновенно закрывался.
 *
 * Размер: окно ПОДСТРАИВАЕТСЯ под экран конкретно установленного
 * расширения — включаем enablePreferredSizeMode и ставим границы
 * ровно под preferred-size-changed (как это делает сам Chrome).
 * Жёсткие лимиты — только как в Chrome (800×600) и края окна браузера:
 * никакой отсебятины вроде max-width 480, из-за которой «широкие»
 * расширения обрезались. Форма — ПРЯМОУГОЛЬНАЯ, без скруглений
 * (radius 0): popup рисуется ровно в габаритах своего экрана.
 *
 * Закрывается: повторным кликом по кнопке, кликом вне popup (потеря
 * фокуса), при закрытии своего окна.
 */

const { session: electronSession } = require('electron');
const popupLayer = require('./popup-layer');
const { getPopupUrl } = require('./extensions-loader');
const { MAIN_PARTITION } = require('./session-policy');

// Лимиты как в Chrome: popup расширения не больше 800×600.
const POPUP_MAX_WIDTH = 800;
const POPUP_MAX_HEIGHT = 600;
const POPUP_MIN_WIDTH = 100;
const POPUP_MIN_HEIGHT = 120;
// Пока расширение не сообщило размер своего popup'а.
const POPUP_FALLBACK_WIDTH = 380;

function toggleForWindow(winId, extId, anchorX) {
  const url = getPopupUrl(extId);
  if (!url) return false;
  return popupLayer.togglePopup(winId, {
    key: `ext:${extId}`,
    url,
    // Сессия расширений: chrome-extension://<id>/… доступен только здесь.
    // Сессия та же (persist:zirconium-main), что и у вкладок, поэтому
    // preload'ы electron-chrome-extensions дают popup'у живые chrome.*-API.
    session: electronSession.fromPartition(MAIN_PARTITION),
    enablePreferredSize: true,
    width: POPUP_FALLBACK_WIDTH,
    height: POPUP_MAX_HEIGHT,
    anchorX,
    // Прямоугольное окно без скруглений — ровно экран расширения.
    radius: 0,
    place: (view, record, size, pref) => {
      const [w, h] = size;
      const maxW = Math.min(POPUP_MAX_WIDTH, w - 16); // не шире окна
      const maxH = Math.min(POPUP_MAX_HEIGHT, h - record.chromeHeight - 8);
      const width = pref
        ? Math.min(maxW, Math.max(POPUP_MIN_WIDTH, Math.round(pref.width)))
        : Math.min(POPUP_FALLBACK_WIDTH, maxW);
      const height = pref
        ? Math.min(maxH, Math.max(POPUP_MIN_HEIGHT, Math.round(pref.height)))
        : Math.min(POPUP_MAX_HEIGHT, Math.max(POPUP_MIN_HEIGHT, h - record.chromeHeight - 8));
      // Центр popup'а — под центром кнопки расширения (anchorX).
      const x = Math.max(8, Math.min(anchorX - width / 2, w - width - 8));
      view.setBounds({ x, y: record.chromeHeight, width, height });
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

/**
 * WindowDrag — резервное перетаскивание окна.
 *
 * Основной механизм — CSS-зоны -webkit-app-region: drag (см. style.css):
 * там, где они работают, mousedown до страницы не доходит и этот модуль
 * просто спит. Но в WebContentsView на некоторых системах/версиях
 * Electron drag-зоны не срабатывают — тогда в дело вступает ручной
 * режим: pointer capture + дельты курсора -> IPC -> win.setPosition.
 *
 * Правила зон (те же, что в CSS):
 *   - шапка, полоса вкладок и пустоты таб-полосы — тянут окно;
 *   - кнопки, поля, сами вкладки — не тянут;
 *   - двойной клик по тянущей зоне — развернуть/восстановить окно.
 */

const zr = window.zirconium;

const INTERACTIVE_SELECTOR =
  'button, input, select, textarea, a, .no-drag, .tab, #address-wrap';
const ZONE_SELECTOR = '#header, #tabstrip, #tabs';

/** Клик пришёлся по интерактивному элементу? */
function isInteractive(target) {
  return !!(target && target.closest && target.closest(INTERACTIVE_SELECTOR));
}

/** Клик пришёлся по зоне перетаскивания? */
function isInZone(target) {
  return !!(target && target.closest && target.closest(ZONE_SELECTOR));
}

export function initWindowDrag() {
  let dragging = false;
  let pointerId = null;
  let lastX = 0;
  let lastY = 0;
  let moved = false;
  let downTime = 0;
  let downTarget = null;

  document.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return; // только левая кнопка
    if (isInteractive(event.target) || !isInZone(event.target)) return;

    dragging = true;
    moved = false;
    downTime = Date.now();
    downTarget = event.target;
    pointerId = event.pointerId;
    lastX = event.screenX;
    lastY = event.screenY;
    try {
      document.body.setPointerCapture(pointerId); // события продолжают приходать
    } catch {
      /* capture не поддерживается — движемся, пока курсор над окном */
    }
  });

  document.addEventListener('pointermove', (event) => {
    if (!dragging) return;
    const dx = event.screenX - lastX;
    const dy = event.screenY - lastY;
    lastX = event.screenX;
    lastY = event.screenY;
    if (dx === 0 && dy === 0) return;
    moved = true;
    zr.windowMoveBy(dx, dy);
  });

  const finish = (event) => {
    if (!dragging) return;
    dragging = false;
    try {
      if (pointerId != null) document.body.releasePointerCapture(pointerId);
    } catch {
      /* захват уже снят */
    }
    pointerId = null;
    zr.windowDragEnd();
    // Короткий клик без движения по зоне — ничего не делаем;
    // двойной клик обрабатывается отдельным событием ниже.
    void event;
    void downTime;
    void downTarget;
  };
  document.addEventListener('pointerup', finish);
  document.addEventListener('pointercancel', finish);

  // Двойной клик по зоне — развернуть/восстановить (как у системного заголовка)
  document.addEventListener('dblclick', (event) => {
    if (isInteractive(event.target) || !isInZone(event.target)) return;
    zr.windowToggleMaximize();
  });
}

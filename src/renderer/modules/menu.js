/**
 * Menu — кнопка ⋮ в шапке.
 *
 * Этап 5 (архитектурное исправление обрезки): само меню рендерится
 * ОТДЕЛЬНЫМ WebContentsView в общем слое попапов (main-процесс,
 * src/main/popup-layer.js) поверх любой открытой страницы — раньше
 * HTML-меню обрезалось нижней границей шапки.
 *
 * Здесь остаётся только кнопка: клик → zr.menuPopover(x) → main
 * открывает/закрывает popup меню (zr://ui/menu.html) под кнопкой.
 */
export function initMenu() {
  const btn = document.getElementById('btn-menu');
  btn.addEventListener('click', (event) => {
    event.stopPropagation();
    const rect = btn.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    window.zirconium.menuPopover(x);
  });
}

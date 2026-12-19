/**
 * Renderer — вход UI. Только связывание: снимки состояния из main
 * кладутся в store, панели подписываются на store сами.
 *
 * Оформление (стиль MD3 Expressive / классика, тема, палитра Material
 * You, тумблер фигур) применяет общий theme.js — и в шапке, и на всех
 * служебных страницах, и в поповерах.
 *
 * Локаль (язык + словарь) едет тем же пакетом настроек — смена
 * применяется мгновенно.
 */
import { state, setState, activeTab, isInternalUrl } from './modules/store.js';
import { setLocale, applyI18n } from './modules/i18n.js';
import { initHeader } from './modules/header.js';
import { initMenu } from './modules/menu.js';
import { initTabsPanel } from './modules/tabs-panel.js';
import { initNavbar, focusAddress } from './modules/navbar.js';
import { initBookmarksBar } from './modules/bookmarks-bar.js';
import { initInfobar } from './modules/infobar.js';
import { initWindowDrag } from './modules/window-drag.js';
import { initDownloadsBtn } from './modules/downloads-btn.js';

const zr = window.zirconium;

// Режим Инкогнито: main открывает UI с ?incognito=1 — свой логотип.
const isIncognito = new URLSearchParams(location.search).get('incognito') === '1';
document.body.classList.toggle('incognito', isIncognito);
document.getElementById('incognito-badge').classList.toggle('hidden', !isIncognito);
const logoImg = document.getElementById('logo-img');
logoImg.src = isIncognito ? 'assets/incognito.png' : 'assets/icon.png';
logoImg.srcset = isIncognito
  ? 'assets/incognito-22.png 1x, assets/incognito-33.png 1.5x, assets/incognito-44.png 2x'
  : 'assets/icon-22.png 1x, assets/icon-33.png 1.5x, assets/icon-44.png 2x';
setState({ isIncognito });

// ---- применение внешнего вида (общее с theme.js) ----
function applyAppearance(payload) {
  if (!payload) return;
  if (window.zrTheme && typeof window.zrTheme.apply === 'function') {
    window.zrTheme.apply(payload); // стиль + тема + палитра + фигуры
  }
}

// 1. Снимки состояния из main-процесса.
zr.onState((snapshot) => setState({ activeId: snapshot.activeId, tabs: snapshot.tabs }));
zr.onWindowState((winState) => setState(winState));
zr.onSettings((payload) => {
  setState({
    settings: payload.settings,
    effectiveTheme: payload.effectiveTheme,
    searchName: payload.searchName,
    searchTemplate: payload.searchTemplate,
    homeUrl: payload.homeUrl,
  });
  applyAppearance(payload);
  setLocale(payload.locale || { lang: 'en', dict: {} });
  applyI18n();
  // Видимость панели закладок (высоту шапки переизмерит ResizeObserver ниже).
  document.getElementById('bookmarks-bar').classList.toggle('hidden', !payload.settings.showBookmarksBar);
});
zr.onBookmarks(({ items }) => setState({ bookmarks: items }));
zr.onExtensions(({ items }) => setState({ extensions: items }));
zr.onAdblockState((adblock) => setState({ adblock })); // счётчик в меню ⋮
zr.onDownloadsRing((ring) => setState({ downloadsRing: ring })); // кнопка загрузок

// 2. Панели интерфейса.
initHeader();
initMenu();           // меню ⋮ (popup в отдельном WebContentsView поверх страницы)
initTabsPanel();
initNavbar();
initBookmarksBar();
initInfobar();        // плашки «сохранить пароль» и «обновление»
initDownloadsBtn();   // кнопка загрузок с кольцом прогресса
initWindowDrag();     // резервное перетаскивание окна + двойной клик = разворот

// 3. Ctrl+L / Alt+D из активной страницы: main просит сфокусировать адрес.
zr.onFocusAddress(focusAddress);

// 4. Горячие клавиши, пока фокус в интерфейсе (когда фокус в странице, их
//    ловит main через before-input-event на каждом WebContentsView).
document.addEventListener('keydown', (event) => {
  const mod = event.ctrlKey || event.metaKey;
  const key = event.key.toLowerCase();
  const openInTab = (url) => zr.newTab(url);
  const activeId = state.activeId;

  if (mod && event.shiftKey && key === 'b') {
    event.preventDefault();
    zr.toggleBookmarksBar(); // Ctrl+Shift+B — панель закладок
  } else if (mod && event.shiftKey && key === 'n') {
    event.preventDefault();
    zr.openIncognitoWindow(); // Ctrl+Shift+N — окно Инкогнито
  } else if (mod && event.shiftKey && key === 't') {
    event.preventDefault();
    zr.undoCloseTab(); // Ctrl+Shift+T — восстановить закрытую вкладку
  } else if (mod && event.shiftKey && key === 'r') {
    event.preventDefault();
    if (activeId != null) zr.pageAction(activeId, 'reload-hard'); // Ctrl+Shift+R
  } else if (mod && key === 'd') {
    event.preventDefault();
    // Ctrl+D — добавить/убрать текущую страницу из закладок
    const tab = activeTab();
    if (tab && tab.url && !isInternalUrl(tab.url)) {
      zr.toggleBookmark(tab.url, tab.title, tab.favicon);
    }
  } else if (mod && key === 't') {
    event.preventDefault();
    zr.newTab(); // Ctrl+T
  } else if (mod && (key === 'w' || key === 'f4')) {
    event.preventDefault();
    if (activeId != null) zr.closeTab(activeId); // Ctrl+W / Ctrl+F4
  } else if (mod && key === 'l') {
    event.preventDefault();
    focusAddress(); // Ctrl+L
  } else if (event.altKey && key === 'd') {
    event.preventDefault();
    focusAddress(); // Alt+D
  } else if (mod && key === 'j') {
    event.preventDefault();
    openInTab('zirconium://downloads/'); // Ctrl+J — Загрузки
  } else if (mod && key === 'h') {
    event.preventDefault();
    openInTab('zirconium://history/'); // Ctrl+H — История
  } else if (mod && key === ',') {
    event.preventDefault();
    openInTab('zirconium://settings/'); // Ctrl+, — Настройки
  } else if ((mod && key === 'r') || event.key === 'F5') {
    event.preventDefault();
    if (activeId != null) zr.pageAction(activeId, 'reload'); // F5 / Ctrl+R
  } else if (event.key === 'F11') {
    event.preventDefault();
    zr.toggleFullscreen(); // F11 — полноэкранный режим окна (и из UI)
  } else if (mod && key === 'tab') {
    event.preventDefault();
    // Ctrl+Tab / Ctrl+Shift+Tab — соседняя вкладка
    const ids = state.tabs.map((x) => x.id);
    const i = ids.indexOf(state.activeId);
    if (ids.length > 1 && i >= 0) {
      const dir = event.shiftKey ? -1 : 1;
      zr.activateTab(ids[(i + dir + ids.length) % ids.length]);
    }
  } else if (mod && /^[1-9]$/.test(key)) {
    event.preventDefault();
    // Ctrl+1..8 — вкладка по номеру, Ctrl+9 — последняя
    if (!state.tabs.length) return;
    if (key === '9') zr.activateTab(state.tabs[state.tabs.length - 1].id);
    else if (state.tabs[Number(key) - 1]) zr.activateTab(state.tabs[Number(key) - 1].id);
  } else if (event.altKey && event.key === 'ArrowLeft') {
    event.preventDefault();
    if (activeId != null) zr.pageAction(activeId, 'back');
  } else if (event.altKey && event.key === 'ArrowRight') {
    event.preventDefault();
    if (activeId != null) zr.pageAction(activeId, 'forward');
  } else if (event.key === 'F12' || (mod && event.shiftKey && key === 'i')) {
    event.preventDefault();
    // DevTools активной вкладки — main открывает их у webContents страницы;
    // из UI это делает то же самое через существующий канал страницы
    if (activeId != null) zr.pageAction(activeId, 'devtools');
  }
});

// 5. Сообщаем main фактическую высоту хрома (шапка + инфопанели + панель
//    закладок + индикатор). Срабатывает при включении панели закладок
//    и при появлении/исчезновении инфопанелей.
const chromeEl = document.getElementById('chrome');
const reportChromeHeight = () => zr.setChromeHeight(chromeEl.getBoundingClientRect().height);
new ResizeObserver(reportChromeHeight).observe(chromeEl);
reportChromeHeight();

// 6. Все подписки готовы — main пришлёт текущее состояние вкладок и окна.
zr.uiReady();

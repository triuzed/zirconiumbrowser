'use strict';

/**
 * Preload моста интерфейса (шапка + вкладки + навигация + закладки +
 * инфопанели + поповеры меню ⋮ / VPN / загрузок / расширений).
 * Узкий API: каждый канал задекларирован явно, никакой общей send/invoke.
 */

const { contextBridge, ipcRenderer } = require('electron');

// Подписка на события main-процесса с функцией отписки.
const subscribe = (channel) => (callback) => {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.off(channel, listener);
};

contextBridge.exposeInMainWorld('zirconium', {
  // ---- окно (кастомные кнопки управления) ----
  windowMinimize: () => ipcRenderer.send('zr:window-control', 'minimize'),
  windowToggleMaximize: () => ipcRenderer.send('zr:window-control', 'toggle-maximize'),
  windowClose: () => ipcRenderer.send('zr:window-control', 'close'),
  onWindowState: subscribe('zr:window-state'),
  getWindowState: () => ipcRenderer.invoke('zr:window-state'),
  // Ручное перетаскивание окна (fallback, если CSS drag-зоны не срабатывают)
  windowMoveBy: (dx, dy) => ipcRenderer.send('zr:window-move-by', { dx, dy }),
  windowDragEnd: () => ipcRenderer.send('zr:window-drag-end'),

  // ---- вкладки ----
  newTab: (url) => ipcRenderer.send('zr:new-tab', url ?? null),
  closeTab: (id) => ipcRenderer.send('zr:close-tab', id),
  activateTab: (id) => ipcRenderer.send('zr:activate-tab', id),
  navigate: (id, url) => ipcRenderer.send('zr:navigate', { id, url }),
  tabContext: (id, x, y) => ipcRenderer.send('zr:tab-context', { id, x, y }),

  // ---- активная страница ----
  pageAction: (id, action) => ipcRenderer.send('zr:page-action', { id, action }),

  // ---- закладки ----
  onBookmarks: subscribe('zr:bookmarks'),
  toggleBookmark: (url, title, favicon) =>
    ipcRenderer.send('zr:bookmark-toggle', { url, title, favicon }),
  removeBookmark: (id) => ipcRenderer.send('zr:bookmark-remove', id),
  bookmarkContext: (id) => ipcRenderer.send('zr:bookmark-context', { id }),

  // ---- настройки (пакет включает язык, словарь и факт. тему) ----
  onSettings: subscribe('zr:settings'),
  toggleBookmarksBar: () => ipcRenderer.send('zr:toggle-bookmarks-bar'),

  // ---- Инкогнито ----
  openIncognitoWindow: () => ipcRenderer.send('zr:new-incognito-window'),

  // ---- расширения ----
  onExtensions: subscribe('zr:extensions'),
  extPopup: (extId, x) => ipcRenderer.send('zr:ext-popup', { extId, x }),

  // ---- пароли (плашка «Сохранить пароль для …?») ----
  onPasswordOffer: subscribe('zr:password-offer'),
  onPasswordDismiss: subscribe('zr:password-dismiss'),
  passwordResponse: (offerId, accept) =>
    ipcRenderer.send('zr:password-response', { offerId, accept }),

  // ---- обновления (панель в шапке) ----
  onUpdateState: subscribe('zr:update-state'),
  updateRestart: () => ipcRenderer.send('zr:update-restart'),

  // ---- AdBlock (щёл/счётчик в меню ⋮) ----
  onAdblockState: subscribe('zr:adblock-state'),
  adblockToggle: () => ipcRenderer.send('zr:adblock-toggle'), // глобальный тумблер

  // ---- VPN (индикатор в шапке + компактный поповер) ----
  onVpnState: subscribe('zr:vpn-state'),
  vpnPopover: (x) => ipcRenderer.send('zr:vpn-popover', { x }),
  // Каналы поповера VPN (main проверяет origin zr://ui/vpn-popover):
  vpnLoad: (url) => ipcRenderer.invoke('zr:vpn-load', { url }),
  vpnConnect: (id) => ipcRenderer.invoke('zr:vpn-connect', { id }),
  vpnConnectManual: ({ scheme, host, port, user, pass }) =>
    ipcRenderer.invoke('zr:vpn-connect-manual', { scheme, host, port, user, pass }),
  vpnDisconnect: () => ipcRenderer.invoke('zr:vpn-disconnect'),
  vpnPing: (id) => ipcRenderer.invoke('zr:vpn-ping', { id }),

  // ---- главное меню ⋮ (popup в отдельном WebContentsView) ----
  menuPopover: (x) => ipcRenderer.send('zr:menu-popover', { x }),
  menuState: () => ipcRenderer.invoke('zr:menu-state'),
  closePopup: () => ipcRenderer.send('zr:close-popup'),

  // ---- загрузки (кнопка с кольцом прогресса + поповер) ----
  onDownloadsRing: subscribe('zr:downloads-ring'),
  downloadsPopover: (x) => ipcRenderer.send('zr:downloads-popover', { x }),
  // Поповер загрузок — этот же preload (zr://ui/downloads-popover.html)
  downloadsList: () => ipcRenderer.invoke('zr:downloads-list'),
  downloadsUi: (action, id) => ipcRenderer.send('zr:downloads-ui', { action, id }),

  // ---- конфигурация/локализация (для страниц на zr://ui: меню, поповеры) ----
  getPageConfig: () => ipcRenderer.invoke('zr:page-config'),
  getLocale: () => ipcRenderer.invoke('zr:locale'),

  // ---- служебное ----
  onState: subscribe('zr:state'),
  onFocusAddress: subscribe('zr:focus-address'),
  setChromeHeight: (height) => ipcRenderer.send('zr:chrome-height', height),
  undoCloseTab: () => ipcRenderer.send('zr:undo-close-tab'),
  uiReady: () => ipcRenderer.send('zr:ui-ready'),
});

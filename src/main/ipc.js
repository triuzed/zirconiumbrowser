'use strict';

/**
 * IPC — все каналы между main-процессом и renderer'ами.
 * Каналы именованные и типизированные; список закрыт.
 *
 * Отправители:
 *   - preload.js (интерфейс: шапка, вкладки, меню ⋮, поповеры загрузок);
 *   - tab-preload.js (страницы вкладок: захват форм входа, настройки,
 *     виджеты, загрузки, сетевые логи, перетаскивание расширений);
 *   - crash-preload.js (окно отчёта о сбое).
 *
 * Чувствительные операции проверяют origin отправителя:
 *   zirconium://settings — пароли, настройки, скрипты, папка загрузок;
 *   zirconium://downloads — история загрузок;
 *   zirconium://netlog — сетевые логи;
 *   zirconium://newtab — быстрые ссылки и виджеты;
 *   zirconium://history — история посещений;
 *   zr://ui/* — поповер загрузок.
 */

const { app, ipcMain, Menu, shell, session: electronSession } = require('electron');
const wm = require('./window-manager');
const tm = require('./tab-manager');
const settings = require('./settings');
const bookmarks = require('./bookmarks');
const passwords = require('./passwords');
const downloads = require('./downloads');
const adblock = require('./adblock');
const netlog = require('./netlog');
const userScripts = require('./user-scripts');
const quickLinks = require('./quick-links');
const widgets = require('./widgets');
const rss = require('./rss');
const history = require('./history');
const updater = require('./updater');
const watchdog = require('./watchdog');
const extPopup = require('./ext-popup');
const extLoader = require('./extensions-loader');
const popover = require('./popover');
const popupLayer = require('./popup-layer');
const notifications = require('./notifications');
const i18n = require('./i18n');

let registered = false; // защита от повторной регистрации (macOS activate)

function registerIpc() {
  if (registered) return;
  registered = true;

  const windowOf = (event) => wm.getBySender(event.sender);
  const originOf = (event) => (event.senderFrame && event.senderFrame.url) || '';
  const isSettingsOrigin = (event) => originOf(event).startsWith('zirconium://settings');
  const isDownloadsOrigin = (event) => originOf(event).startsWith('zirconium://downloads');
  const isNetlogOrigin = (event) => originOf(event).startsWith('zirconium://netlog');
  const isUiOrigin = (event) => originOf(event).startsWith('zr://ui/');
  const isStartOrigin = (event) => originOf(event).startsWith('zirconium://newtab');
  const isHistoryOrigin = (event) => originOf(event).startsWith('zirconium://history');

  // ---- интерфейс ----
  ipcMain.on('zr:ui-ready', (event) => {
    const record = windowOf(event);
    if (!record) return;
    tm.emitState(record.id);
    wm.sendWindowState(record);
    record.uiView.webContents.send('zr:settings', settings.payload());
    record.uiView.webContents.send('zr:bookmarks', { items: bookmarks.getAll() });
    record.uiView.webContents.send('zr:update-state', updater.getState());
    record.uiView.webContents.send('zr:adblock-state', adblock.payload());
    // Расширения живут в обычной сессии — в Инкогнито их не показываем.
    if (!record.isIncognito) {
      record.uiView.webContents.send('zr:extensions', { items: extLoader.getExtensionsMeta() });
    }
  });
  ipcMain.on('zr:chrome-height', (event, height) => wm.setChromeHeight(event.sender, height));
  ipcMain.on('zr:window-control', (event, action) => {
    const record = windowOf(event);
    if (record) wm.windowControl(record, action);
  });
  // Ручное перетаскивание окна (fallback там, где CSS drag-зоны не работают)
  ipcMain.on('zr:window-move-by', (event, { dx, dy }) => wm.moveWindowBy(event.sender, dx, dy));
  ipcMain.on('zr:window-drag-end', (event) => wm.endWindowDrag(event.sender));
  // F11 из интерфейса (когда фокус в шапке, а не в странице)
  ipcMain.on('zr:toggle-fullscreen', (event) => {
    const record = windowOf(event);
    if (record) wm.toggleFullscreen(record.id);
  });
  ipcMain.handle('zr:window-state', (event) => {
    const record = windowOf(event);
    return record
      ? { maximized: wm.isMaximized(record), fullscreen: wm.isFullscreen(record) }
      : { maximized: false, fullscreen: false };
  });

  // ---- вкладки ----
  ipcMain.on('zr:new-tab', (event, url) => {
    const record = windowOf(event);
    if (record) tm.createTab(url, { windowId: record.id });
  });
  ipcMain.on('zr:close-tab', (_e, id) => tm.closeTab(id));
  ipcMain.on('zr:activate-tab', (_e, id) => tm.activateTab(id));
  ipcMain.on('zr:navigate', (_e, { id, url }) => tm.navigate(id, url));
  ipcMain.on('zr:page-action', (_e, { id, action }) => tm.pageAction(id, action));
  ipcMain.on('zr:tab-context', (event, { id, x, y }) => {
    if (typeof id === 'number') tm.showTabContextMenu(id, { x, y });
  });

  // ---- закладки ----
  ipcMain.on('zr:bookmark-toggle', (_e, { url, title, favicon }) => {
    if (!url) return;
    if (bookmarks.has(url)) bookmarks.removeByUrl(url);
    else bookmarks.add({ url, title, favicon });
  });
  ipcMain.on('zr:bookmark-remove', (_e, id) => bookmarks.removeById(id));
  // Правый клик по закладке в панели — системное меню.
  ipcMain.on('zr:bookmark-context', (event, { id }) => {
    const record = windowOf(event);
    const bm = bookmarks.getById(id);
    if (!record || !record.win || !bm) return;
    const L = i18n.payload().lang;
    Menu.buildFromTemplate([
      {
        label: i18n.t(L, 'common.open'),
        click: () => {
          const tabId = tm.getActiveTabId(record.id);
          if (tabId) tm.navigate(tabId, bm.url);
        },
      },
      {
        label: `${i18n.t(L, 'header.newTab')} — ${bm.title.slice(0, 30)}`,
        click: () => tm.createTab(bm.url, { windowId: record.id }),
      },
      { type: 'separator' },
      { label: i18n.t(L, 'context.removeBookmark'), click: () => bookmarks.removeById(bm.id) },
    ]).popup({ window: record.win });
  });

  // ---- настройки ----
  ipcMain.on('zr:toggle-bookmarks-bar', () => {
    settings.patch({ showBookmarksBar: !settings.get().showBookmarksBar });
  });

  // ---- Инкогнито ----
  ipcMain.on('zr:new-incognito-window', (_e, url) => tm.openIncognitoWindow(url || undefined));

  // ---- Главное меню ⋮: отдельный WebContentsView поверх страницы ----
  // Раньше меню рисовалось HTML-слоем шапки и обрезалось снизу её
  // границей; теперь это полноценный popup в общем слое попапов.
  const MENU_W = 276;
  ipcMain.on('zr:menu-popover', (event, { x } = {}) => {
    const record = windowOf(event);
    if (!record || !record.win) return;
    const anchorX = Number(x) || 0;
    popupLayer.togglePopup(record.id, {
      key: 'menu',
      url: 'zr://ui/menu.html',
      width: MENU_W,
      height: 462,
      anchorX,
      place: (view, rec, size) => {
        const [w, h] = size;
        const height = Math.min(462, Math.max(220, h - rec.chromeHeight - 14));
        // правый край меню — у кнопок окна, под кнопкой ⋮
        const menuX = Math.max(8, Math.min(anchorX - 22, w - MENU_W - 10));
        view.setBounds({ x: menuX, y: rec.chromeHeight + 4, width: MENU_W, height });
      },
    });
  });

  // Состояние для меню ⋮ (локаль + счётчик AdBlock + настройки).
  ipcMain.handle('zr:menu-state', (event) => {
    const record = windowOf(event);
    const tab = record ? tm.getActiveTab(record.id) : null;
    return {
      version: app.getVersion(),
      publisher: 'triuzed',
      locale: i18n.payload(),
      settings: settings.get(),
      effectiveTheme: settings.effectiveTheme(),
      adblock: adblock.payload(),
      activeTab: tab
        ? { id: tab.id, hasVideo: !!tab.hasVideo, url: tab.url || '' }
        : null,
    };
  });

  // ---- Поповер расширений (кнопка-пазл рядом с Инкогнито) ----
  const EXT_POPOVER_W = 340;
  ipcMain.on('zr:extensions-popover', (event, { x } = {}) => {
    const record = windowOf(event);
    if (!record || record.isIncognito || !record.win) return;
    const [w] = record.win.getContentSize();
    const anchorX = Number(x) > 0 ? Number(x) : Math.max(60, w - 140);
    popupLayer.togglePopup(record.id, {
      key: 'extensions',
      url: 'zr://ui/extensions-popover.html',
      width: EXT_POPOVER_W,
      height: 420,
      anchorX,
      place: (view, rec, size) =>
        popupLayer.placeUnderHeader(view, rec, size, {
          anchorX,
          width: EXT_POPOVER_W,
          height: 420,
        }),
    });
  });
  // Вкл/выкл расширения из поповера (проверка origin — только страница поповера)
  ipcMain.handle('zr:ext-set-enabled', (event, { dir, enabled }) => {
    if (!originOf(event).startsWith('zr://ui/extensions-popover')) {
      return { ok: false, error: 'forbidden' };
    }
    if (typeof dir !== 'string') return { ok: false, error: 'bad request' };
    return enabled ? extLoader.enableExtension(dir) : extLoader.disableExtension(dir);
  });

  // ---- Тосты-уведомления (кликом закрываются раньше времени) ----
  ipcMain.on('zr:toast-close', (event) => notifications.closeBySender(event.sender));
  ipcMain.handle('zr:toast-data-get', (event) => notifications.payloadFor(event.sender));

  // Поповер закрывает сам себя (действие в меню, Escape).
  ipcMain.on('zr:close-popup', (event) => popupLayer.closeBySender(event.sender));

  // ---- расширения ----
  ipcMain.on('zr:ext-popup', (event, { extId, x }) => {
    const record = windowOf(event);
    if (!record || record.isIncognito) return;
    extPopup.toggleForWindow(record.id, extId, Number(x) || 0);
  });

  // ---- AdBlock: per-site исключения из Настроек → Приватность ----
  ipcMain.on('zr:shield-toggle-site', (event) => {
    const record = windowOf(event) || wm.getByWebContentsId(event.sender.id);
    if (!record) return;
    const tab = tm.getActiveTab(record.id);
    let host = '';
    try {
      if (tab && tab.url) host = new URL(tab.url).hostname;
    } catch {
      host = '';
    }
    if (host) adblock.toggleSite(host);
  });

  // ---- пароли ----
  // Страница прислала отправленную форму входа — предложить сохранение.
  ipcMain.on('zr:password-submit', (event, payload) => {
    if (!payload || typeof payload !== 'object') return;
    passwords.handleFormSubmit(event.sender, {
      login: String(payload.login || ''),
      password: String(payload.password || ''),
    });
  });
  // Ответ с плашки в шапке (интерфейс окна).
  ipcMain.on('zr:password-response', (_e, { offerId, accept }) => {
    if (!offerId) return;
    passwords.respondOffer(offerId, !!accept);
  });
  // Раздел «Пароли» в настройках — только со страницы настроек.
  ipcMain.handle('zr:passwords-list', (event) => {
    if (!isSettingsOrigin(event)) return { ok: false, error: 'forbidden' };
    return { ok: true, items: passwords.list() };
  });
  ipcMain.handle('zr:password-reveal', (event, { id }) => {
    if (!isSettingsOrigin(event)) return { ok: false, error: 'forbidden' };
    const password = id ? passwords.reveal(id) : null;
    return password === null ? { ok: false, error: 'decrypt' } : { ok: true, password };
  });
  ipcMain.handle('zr:password-delete', (event, { id }) => {
    if (!isSettingsOrigin(event)) return { ok: false, error: 'forbidden' };
    return { ok: passwords.remove(id) };
  });

  // ---- менеджер расширений (Настройки → Расширения) ----
  ipcMain.handle('zr:ext-toggle', (event, { dir, enabled }) => {
    if (!isSettingsOrigin(event) || typeof dir !== 'string') return { ok: false, error: 'forbidden' };
    return enabled ? extLoader.enableExtension(dir) : extLoader.disableExtension(dir);
  });
  ipcMain.handle('zr:ext-remove', (event, { dir }) => {
    if (!isSettingsOrigin(event) || typeof dir !== 'string') return { ok: false, error: 'forbidden' };
    return extLoader.removeExtension(dir);
  });
  ipcMain.handle('zr:ext-install', async (event, { archivePath }) => {
    if (!isSettingsOrigin(event) || typeof archivePath !== 'string') {
      return { ok: false, error: 'forbidden' };
    }
    return extLoader.installFromArchive(archivePath);
  });

  // ---- обновления ----
  ipcMain.handle('zr:check-updates', (event) => {
    if (!isSettingsOrigin(event)) return { ok: false, error: 'forbidden' };
    return updater.checkNow();
  });
  ipcMain.on('zr:update-restart', () => updater.restartAndInstall());

  // ---- загрузки: кнопка в шапке, поповер, страница истории ----
  ipcMain.on('zr:downloads-popover', (event, { x }) => {
    const record = windowOf(event);
    if (record) downloads.togglePopover(record.id, Number(x) || 0);
  });
  ipcMain.handle('zr:downloads-list', (event) => {
    if (!isUiOrigin(event)) return { ok: false, error: 'forbidden' };
    // поповер принадлежит окну по sender
    const record = wm.getByWebContentsId(event.sender.id);
    return { ok: true, ...(record ? downloads.itemsFor(record.id) : downloads.itemsFor(null)) };
  });
  ipcMain.handle('zr:downloads-page', (event) => {
    if (!isDownloadsOrigin(event)) return { ok: false, error: 'forbidden' };
    return { ok: true, ...downloads.allHistory() };
  });
  ipcMain.on('zr:downloads-ui', (event, { action, id }) => {
    const record = wm.getByWebContentsId(event.sender.id);
    const winId = record ? record.id : null;
    switch (action) {
      case 'pause':
        downloads.pause(id);
        break;
      case 'resume':
        downloads.resume(id);
        break;
      case 'cancel':
        downloads.cancel(id);
        break;
      case 'show-in-folder':
        downloads.showInFolder(id);
        break;
      case 'open-file':
        downloads.openFile(id);
        break;
      case 'clear-history':
        downloads.clearHistory();
        break;
      case 'open-downloads-page': {
        const win = winId != null ? record : wm.getMainWindow();
        if (win) tm.createTab('zirconium://downloads/', { windowId: win.id });
        break;
      }
      default:
        break;
    }
  });
  // Настройки → Загрузки
  ipcMain.handle('zr:downloads-config', (event) => {
    if (!isSettingsOrigin(event)) return { ok: false, error: 'forbidden' };
    return { ok: true, ...downloads.config() };
  });
  ipcMain.handle('zr:downloads-choose-folder', (event) => {
    if (!isSettingsOrigin(event)) return { ok: false, error: 'forbidden' };
    const record = windowOf(event);
    return downloads.chooseFolder(record ? record.id : null);
  });

  // ---- виджеты стартовой страницы (zirconium://newtab) ----
  ipcMain.handle('zr:widgets-get', (event) => {
    if (!isStartOrigin(event)) return { ok: false, error: 'forbidden' };
    return { ok: true, data: widgets.get(), topSites: history.topSites(8) };
  });
  ipcMain.handle('zr:widgets-save', (event, { patch } = {}) => {
    if (!isStartOrigin(event) || !patch || typeof patch !== 'object') {
      return { ok: false, error: 'forbidden' };
    }
    const res = widgets.patch(patch);
    if (res.ok) res.topSites = history.topSites(8); // топ сайтов мог измениться
    return res;
  });

  // ---- RSS-новости стартовой страницы (zirconium://newtab) ----
  ipcMain.handle('zr:rss-get', (event) => {
    if (!isStartOrigin(event)) return { ok: false, error: 'forbidden' };
    return rss.getForPage();
  });
  ipcMain.handle('zr:rss-feed-add', (event, { query } = {}) => {
    if (!isStartOrigin(event) || typeof query !== 'string') {
      return { ok: false, error: 'forbidden' };
    }
    return rss.addFeed(query);
  });
  ipcMain.handle('zr:rss-feed-remove', (event, { id } = {}) => {
    if (!isStartOrigin(event) || typeof id !== 'string') {
      return { ok: false, error: 'forbidden' };
    }
    return rss.removeFeed(id);
  });
  // Ручное обновление новостей (кнопка в виджете).
  ipcMain.handle('zr:rss-refresh', (event) => {
    if (!isStartOrigin(event)) return { ok: false, error: 'forbidden' };
    return rss.refreshNow();
  });

  // ---- меню ⋮ в шапке: глобальный тумблер AdBlock ----
  ipcMain.on('zr:adblock-toggle', () => {
    settings.patch({ adblockEnabled: !settings.get().adblockEnabled });
    adblock.broadcastState();
  });

  // Ctrl+Shift+T из интерфейса (когда фокус в шапке, не в странице)
  ipcMain.on('zr:undo-close-tab', () => tm.undoCloseTab());

  // ---- быстрые ссылки стартовой страницы (zirconium://newtab) ----
  ipcMain.handle('zr:quicklinks-list', (event) => {
    if (!isStartOrigin(event)) return { ok: false, error: 'forbidden' };
    return { ok: true, items: quickLinks.list() };
  });
  ipcMain.handle('zr:quicklinks-save', (event, { link }) => {
    if (!isStartOrigin(event) || !link || typeof link !== 'object') {
      return { ok: false, error: 'forbidden' };
    }
    return quickLinks.upsert(link);
  });
  ipcMain.handle('zr:quicklinks-delete', (event, { id }) => {
    if (!isStartOrigin(event) || typeof id !== 'string') return { ok: false, error: 'forbidden' };
    return quickLinks.remove(id);
  });

  // ---- История посещений (zirconium://history) ----
  ipcMain.handle('zr:history-list', (event, { filter } = {}) => {
    if (!isHistoryOrigin(event)) return { ok: false, error: 'forbidden' };
    return { ok: true, items: history.list(filter) };
  });
  ipcMain.handle('zr:history-clear', (event) => {
    if (!isHistoryOrigin(event)) return { ok: false, error: 'forbidden' };
    return history.clear();
  });
  // Удаление одной записи (крестик в списке истории).
  ipcMain.handle('zr:history-remove', (event, { id }) => {
    if (!isHistoryOrigin(event) || typeof id !== 'string') return { ok: false, error: 'forbidden' };
    return history.remove(id);
  });

  // ---- очистка данных браузера (Настройки → Приватность) ----
  ipcMain.handle('zr:clear-data', async (event, { cache, cookies, history: wipeHistory } = {}) => {
    if (!isSettingsOrigin(event)) return { ok: false, error: 'forbidden' };
    const targetSession = electronSession.fromPartition('persist:zirconium-main');
    try {
      if (wipeHistory) history.clear(); // история хранится в файле, не в сессии
      if (cache) await targetSession.clearCache();
      if (cookies) {
        await targetSession.clearStorageData({
          storages: ['cookies', 'localstorage', 'indexdb', 'serviceworkers', 'cachestorage'],
        });
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // ---- пользовательские скрипты (Настройки → Режим разработчика) ----
  ipcMain.handle('zr:userscripts-list', (event) => {
    if (!isSettingsOrigin(event)) return { ok: false, error: 'forbidden' };
    return { ok: true, items: userScripts.list() };
  });
  ipcMain.handle('zr:userscripts-save', (event, { script }) => {
    if (!isSettingsOrigin(event) || !script || typeof script !== 'object') {
      return { ok: false, error: 'forbidden' };
    }
    return { ok: true, script: userScripts.upsert(script) };
  });
  ipcMain.handle('zr:userscripts-delete', (event, { id }) => {
    if (!isSettingsOrigin(event)) return { ok: false, error: 'forbidden' };
    return { ok: userScripts.remove(id) };
  });

  // ---- сетевые логи (zirconium://netlog) ----
  ipcMain.handle('zr:netlog-entries', (event) => {
    if (!isNetlogOrigin(event)) return { ok: false, error: 'forbidden' };
    return { ok: true, items: netlog.getEntries() };
  });
  ipcMain.handle('zr:netlog-clear', (event) => {
    if (!isNetlogOrigin(event)) return { ok: false, error: 'forbidden' };
    netlog.clear();
    return { ok: true };
  });

  // ---- окно отчёта о сбое (crash-preload) ----
  ipcMain.handle('zr:crash-info', () => watchdog.crashInfo());
  ipcMain.on('zr:crash-copy-log', () => watchdog.copyLog());
  ipcMain.on('zr:crash-copy-email', () => watchdog.copyEmail());
  ipcMain.on('zr:crash-mailto', () => watchdog.openMailto());
  ipcMain.on('zr:crash-restart', () => watchdog.restartApp());

  // ---- мост для страниц ----
  ipcMain.on('zr:browser-info', (event) => {
    event.returnValue = { name: 'Zirconium', version: app.getVersion() };
  });
  ipcMain.on('zr:page-event', (_e, payload) => {
    console.log('[zirconium][page-event]', JSON.stringify(payload));
    // Сайт захватил курсор (Pointer Lock API) — тутор в фирменном тосте.
    if (payload && payload.name === 'pointerlock' && payload.payload) {
      const record = wm.getByWebContentsId(_e.sender.id);
      if (record && payload.payload.locked) notifications.notifyPointerLock(record.id);
    }
  });
  // Медиа-состояние страницы (есть ли <video>) для кнопки PiP.
  ipcMain.on('zr:page-media', (event, payload) => {
    if (payload && typeof payload === 'object') {
      tm.setMediaState(event.sender.id, { hasVideo: !!payload.hasVideo });
    }
  });

  // ---- конфигурация для служебных страниц (newtab/settings/history/…) ----
  ipcMain.handle('zr:page-config', () => ({
    version: app.getVersion(),
    publisher: 'triuzed',
    settings: settings.get(),
    effectiveTheme: settings.effectiveTheme(),
    search: settings.getSearchInfo(), // { name, template }
    home: settings.getHomePage(),
    extensionsPath: extLoader.EXTENSIONS_DIR,
    extensions: extLoader.getExtensionsMeta(),
    locale: i18n.payload(),
    languages: i18n.languages(),
  }));

  // Локализация (словарь + язык) для страниц и поповеров.
  ipcMain.handle('zr:locale', () => i18n.payload());

  // Менять настройки можно только со страницы zirconium://settings.
  ipcMain.handle('zr:page-settings-set', (event, patch) => {
    if (!isSettingsOrigin(event)) return { ok: false, error: 'forbidden' };
    settings.patch(patch || {});
    return { ok: true, settings: settings.get() };
  });

  // Открыть папку расширений — тоже только со страницы настроек.
  ipcMain.handle('zr:open-extensions-dir', (event) => {
    if (!isSettingsOrigin(event)) return { ok: false, error: 'forbidden' };
    try {
      extLoader.ensureDir(); // каталог существует и это папка (не файл)
      shell.openPath(extLoader.EXTENSIONS_DIR);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
}

module.exports = { registerIpc };

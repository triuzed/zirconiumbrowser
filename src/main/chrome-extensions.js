'use strict';

/**
 * ChromeExtensions — интеграция библиотеки electron-chrome-extensions.
 *
 * Библиотека добавляет расширениям Chrome полноценные API:
 * chrome.tabs, chrome.windows, chrome.action, chrome.webRequest,
 * chrome.storage, chrome.contextMenus и т.д. Её preload автоматически
 * подключается к сессии persist:zirconium-main (и ко всем вкладкам
 * этой сессии), поэтому расширения реально работают на страницах:
 * блокировщики видят запросы, менеджеры вкладок — вкладки, а попапы
 * (наши ext-popup-вью) получают живые chrome.*-API.
 *
 * Связка с нашей архитектурой BaseWindow + WebContentsView:
 *   addTab(webContents, window)   — окно используется библиотекой только
 *                                   как ключ Map, BaseWindow подходит;
 *   selectTab(webContents)        — при смене активной вкладки;
 *   removeTab(webContents)        — при закрытии;
 *   createTab/createWindow/...    — обработчики chrome.tabs/windows.create.
 *
 * Инкогнито-вкладки живут в других партициях и библиотеке не
 * передаются (расширения в Инкогнито не работают — как в больших браузерах
 * до явного разрешения).
 */

const { session } = require('electron');
const { ElectronChromeExtensions } = require('electron-chrome-extensions');
const { MAIN_PARTITION } = require('./session-policy');

// tm и wm подключаются лениво: chrome-extensions ← tab-manager — цикл,
// при верхнеуровневом require оба модуля получали пустые экспорты.
const tm = () => require('./tab-manager');
const wm = () => require('./window-manager');

let instance = null;
let mainSession = null;

function init(targetSession) {
  mainSession = targetSession;
  ElectronChromeExtensions.handleCRXProtocol(targetSession);

  instance = new ElectronChromeExtensions({
    session: targetSession,
    // chrome.tabs.create — открываем вкладку в главном окне
    createTab(details) {
      try {
        const win = wm().getMainWindow() || wm().getFocusedWindow();
        if (!win) return null;
        const url = details && details.url ? String(details.url) : undefined;
        const activate = !details || details.active !== false;
        const id = tm().createTab(url, { windowId: win.id, activate });
        return id != null ? { id } : null;
      } catch (err) {
        console.warn(`[zirconium] ext createTab: ${err.message}`);
        return null;
      }
    },
    // chrome.tabs.update / выбор вкладки
    selectTab(tab, _browserWindow) {
      try {
        const id = tm().findTabIdByWebContents(tab);
        if (id != null) tm().activateTab(id);
      } catch {
        /* вкладка могла закрыться */
      }
    },
    // chrome.tabs.remove
    removeTab(tab, _browserWindow) {
      try {
        const id = tm().findTabIdByWebContents(tab);
        if (id != null) tm().closeTab(id);
      } catch {
        /* уже закрыта */
      }
    },
    // chrome.windows.create — новое окно Zirconium (обычное или Инкогнито)
    createWindow(details) {
      try {
        if (details && details.incognito) {
          const record = tm().openIncognitoWindow();
          const url = details.url ? String(details.url) : undefined;
          if (record && url) tm().createTab(url, { windowId: record.id, activate: true });
          return record ? record.win : null;
        }
        const record = wm().createWindow({ isIncognito: false });
        const url = details && details.url ? String(details.url) : undefined;
        tm().createTab(url, { windowId: record.id, activate: true });
        return record.win;
      } catch (err) {
        console.warn(`[zirconium] ext createWindow: ${err.message}`);
        return null;
      }
    },
    // chrome.windows.remove
    removeWindow(browserWindow) {
      try {
        if (browserWindow && !browserWindow.isDestroyed()) browserWindow.close();
      } catch {
        /* окно уже закрыто */
      }
    },
    // chrome.permissions.request — разрешаем всё (браузер максимальной свободы)
    requestPermissions(_extension, _permissions, callback) {
      if (typeof callback === 'function') callback(true);
    },
  });

  console.log('[zirconium] chrome-extensions: API расширений подключены (сессия ' + MAIN_PARTITION + ')');
  return instance;
}

/** Вкладка создана в main-сессии — регистрируем в chrome.tabs. */
function onTabCreated(webContents, window) {
  if (!instance || !webContents) return;
  try {
    if (webContents.session !== mainSession) return; // Инкогнито — мимо
    instance.addTab(webContents, window);
  } catch {
    /* расширения не должны ломать вкладки */
  }
}

/** Сменилась активная вкладка — уведомляем chrome.tabs. */
function onTabActivated(webContents) {
  if (!instance || !webContents) return;
  try {
    if (webContents.session !== mainSession) return;
    instance.selectTab(webContents);
  } catch {
    /* не критично */
  }
}

/** Вкладка закрыта — убираем из chrome.tabs. */
function onTabClosed(webContents) {
  if (!instance || !webContents) return;
  try {
    if (webContents.isDestroyed()) return; // removeTab требует живой wc? нет — но безопаснее так
    if (webContents.session !== mainSession) return;
    instance.removeTab(webContents);
  } catch {
    /* не критично */
  }
}

module.exports = { init, onTabCreated, onTabActivated, onTabClosed };

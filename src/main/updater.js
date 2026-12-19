'use strict';

/**
 * Updater — автообновление через GitHub Releases (electron-updater).
 *
 * Репозиторий: github.com/triuzed/zirconiumbrowser (см. publish в
 * package.json и dev-app-update.yml для режима разработки).
 *
 * Поведение:
 *   - через 5 секунд после запуска — тихая проверка;
 *   - если есть новая версия — скачиваем автоматически и показываем
 *     в шапке компактную панель с прогрессом («Перезапустить и обновить»);
 *   - текущая версия и кнопка «Проверить обновления» — в Настройках.
 *
 * electron-updater отсутствует (например, не выполнен npm install) —
 * приложение продолжает работать, раздел обновлений честно сообщает
 * «недоступно».
 */

const { app } = require('electron');
const wm = require('./window-manager');
const tm = require('./tab-manager');

let autoUpdater = null;
let state = {
  status: 'idle', // idle | checking | available | downloading | ready | uptodate | error | unavailable
  version: null, // доступная версия
  percent: 0,
  transferred: 0,
  total: 0,
  message: '',
};

function init() {
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch {
    state = { ...state, status: 'unavailable', message: 'модуль electron-updater не установлен' };
    console.warn('[zirconium] updater: electron-updater не установлен — автообновление отключено');
    return;
  }

  // В режиме разработки читаем dev-app-update.yml (тот же GitHub-репозиторий),
  // чтобы кнопка «Проверить обновления» работала и при npm start.
  autoUpdater.forceDevUpdateConfig = !app.isPackaged;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('checking-for-update', () => set({ status: 'checking', message: '' }));
  autoUpdater.on('update-available', (info) =>
    set({ status: 'available', version: info ? info.version : null, percent: 0, message: '' })
  );
  autoUpdater.on('update-not-available', () =>
    set({ status: 'uptodate', version: null, percent: 0, message: '' })
  );
  autoUpdater.on('download-progress', (progress) =>
    set({
      status: 'downloading',
      percent: Math.round(progress.percent || 0),
      transferred: progress.transferred || 0,
      total: progress.total || 0,
      message: '',
    })
  );
  autoUpdater.on('update-downloaded', (info) =>
    set({
      status: 'ready',
      version: info ? info.version : null,
      percent: 100,
      message: '',
    })
  );
  autoUpdater.on('error', (err) => {
    set({ status: 'error', message: (err && err.message) || 'неизвестная ошибка' });
    console.warn(`[zirconium] updater: ${err && err.message}`);
  });
}

function set(patch) {
  state = { ...state, ...patch };
  broadcast();
}

/** Панель в шапке + страница настроек получают одно и то же состояние. */
function broadcast() {
  wm.sendToAllWindows('zr:update-state', getState());
  tm.sendToPages('zr:update-state', getState(), { scheme: 'zirconium' });
}

function getState() {
  return { ...state, currentVersion: app.getVersion() };
}

/** Тихая проверка при запуске (с задержкой, чтобы не тормозить старт). */
function checkOnStartup() {
  if (!autoUpdater) return;
  setTimeout(() => {
    autoUpdater.checkForUpdates().catch(() => {
      /* ошибки приходят событием error */
    });
  }, 5000);
}

/** Проверка по кнопке из Настроек. */
function checkNow() {
  if (!autoUpdater) {
    const result = { ok: false, error: 'electron-updater не установлен' };
    set({ status: 'unavailable', message: result.error });
    return result;
  }
  set({ status: 'checking', message: '' });
  autoUpdater.checkForUpdates().catch((err) => {
    set({ status: 'error', message: (err && err.message) || 'проверка не удалась' });
  });
  return { ok: true };
}

/** «Перезапустить и обновить». */
function restartAndInstall() {
  if (!autoUpdater) return false;
  autoUpdater.quitAndInstall(true, true);
  return true;
}

module.exports = { init, checkOnStartup, checkNow, restartAndInstall, getState };

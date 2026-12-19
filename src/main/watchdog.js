'use strict';

/**
 * Watchdog — перехват критических ошибок и окно отчёта о сбое.
 *
 * Ловим:
 *   - process.on('uncaughtException') — критично: пишем лог, открываем
 *     компактное краш-окно Zirconium (причина, «Скопировать лог»,
 *     поддержка galkatt639@gmail.com, «Перезапустить Zirconium»);
 *   - process.on('unhandledRejection') — лог + файл отчёта (браузер жив,
 *     окно не открываем, чтобы не дёргать пользователя);
 *   - app.on('child-process-gone') — GPU/утилиты: лог (Chromium сам
 *     перезапускает GPU-процесс).
 *
 * Падения рендера вкладок ловит tab-manager (страница вкладки показывает
 * краш-экран и кнопку перезагрузки), падение UI-интерфейса —
 * window-manager (перезагружает шапку).
 *
 * Логи: userData/crash-logs/crash-YYYYMMDD-HHmmss.log (+ .prev для сдвига).
 */

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, clipboard, shell } = require('electron');

const SUPPORT_EMAIL = 'galkatt639@gmail.com';
const PUBLISHER = 'triuzed'; // издатель браузера
let crashWindow = null;
let fatalHandled = false;

function crashDir() {
  return path.join(app.getPath('userData'), 'crash-logs');
}

function writeCrashLog(kind, error) {
  try {
    fs.mkdirSync(crashDir(), { recursive: true });
    const stamp = new Date();
    const name = `crash-${stamp.toISOString().replace(/[:.]/g, '-').slice(0, 19)}.log`;
    const file = path.join(crashDir(), name);
    const text = [
      `Zirconium crash report — ${stamp.toISOString()}`,
      `Тип: ${kind}`,
      `Версия: ${app.getVersion()}`,
      `Electron: ${process.versions.electron} / Chromium: ${process.versions.chrome} / Node: ${process.versions.node}`,
      `Платформа: ${process.platform} ${process.arch}`,
      '',
      `Ошибка: ${error && error.message ? error.message : String(error)}`,
      error && error.stack ? `\n${error.stack}` : '',
      '',
    ].join('\n');
    fs.writeFileSync(file, text);
    console.error(`[zirconium][watchdog] ${kind}: ${error && error.message}`, error && error.stack);
    return { file, text };
  } catch (writeErr) {
    console.error('[zirconium][watchdog] лог не записан:', writeErr && writeErr.message);
    return { file: null, text: `Тип: ${kind}\nОшибка: ${error && error.message}` };
  }
}

/** Системная информация о падении для краш-окна. */
let lastCrash = { reason: '', logText: '', logFile: null };

function showCrashWindow(reason, logText, logFile) {
  if (crashWindow && !crashWindow.isDestroyed()) return; // уже показано
  try {
    lastCrash = { reason: String(reason).slice(0, 400), logText, logFile };

    crashWindow = new BrowserWindow({
      width: 560,
      height: 520,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      frame: false,
      show: false,
      backgroundColor: '#0d0d0f',
      icon: path.join(__dirname, '..', 'renderer', 'assets', 'icon.png'),
      title: 'Zirconium',
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload', 'crash-preload.js'),
        contextIsolation: true,
        webSecurity: false,
      },
    });
    crashWindow.loadURL('zr://ui/crash-window.html');
    crashWindow.once('ready-to-show', () => crashWindow.show());
    // Окно закрыли без перезапуска — завершаем аварийный процесс.
    crashWindow.on('closed', () => {
      crashWindow = null;
      if (fatalHandled) app.exit(1);
    });
  } catch (err) {
    console.error('[zirconium][watchdog] не удалось открыть окно ошибки:', err && err.message);
    if (fatalHandled) app.exit(1);
  }
}

function init() {
  process.on('uncaughtException', (error) => {
    const { file, text } = writeCrashLog('uncaughtException', error);
    if (fatalHandled) {
      // вторая ошибка в аварийном состоянии — выходим сразу
      try {
        app.exit(1);
      } catch {
        process.exit(1);
      }
      return;
    }
    fatalHandled = true;
    showCrashWindow(error && error.message, text, file);
    // не выходим сразу: даём пользователю прочитать отчёт и перезапустить
  });

  process.on('unhandledRejection', (reason) => {
    writeCrashLog('unhandledRejection', reason instanceof Error ? reason : new Error(String(reason)));
  });

  app.on('child-process-gone', (_event, details) => {
    // GPU-процесс и утилиты перезапускаются Chromium'ом сами — только лог
    const text = `child-process-gone: type=${details.type} reason=${details.reason} exitCode=${details.exitCode}`;
    console.warn(`[zirconium][watchdog] ${text}`);
    try {
      fs.mkdirSync(crashDir(), { recursive: true });
      fs.appendFileSync(
        path.join(crashDir(), 'child-process.log'),
        `${new Date().toISOString()} ${text}\n`
      );
    } catch {
      /* лог не критичен */
    }
  });
}

// ---------- мост для краш-окна ----------

function crashInfo() {
  return {
    reason: lastCrash.reason,
    logText: lastCrash.logText,
    email: SUPPORT_EMAIL,
    publisher: PUBLISHER,
  };
}

function copyLog(text) {
  clipboard.writeText(text || lastCrash.logText);
}

function copyEmail() {
  clipboard.writeText(SUPPORT_EMAIL);
}

function openMailto() {
  shell.openExternal(
    `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent('Zirconium crash report')}&body=${encodeURIComponent(
      (lastCrash.logText || '').slice(0, 1500)
    )}`
  );
}

function restartApp() {
  app.relaunch();
  app.exit(0);
}

function closeCrashWindow() {
  if (crashWindow && !crashWindow.isDestroyed()) crashWindow.close();
}

module.exports = { init, crashInfo, copyLog, copyEmail, openMailto, restartApp, closeCrashWindow };

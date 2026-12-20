'use strict';

/**
 * Zirconium — точка входа main-процесса.
 * Здесь только порядок запуска; вся логика — в src/main/*.
 */

const path = require('path');
const { pathToFileURL } = require('url');
const { app, session, nativeTheme } = require('electron');
const { MAIN_PARTITION } = require('./src/main/session-policy');

// ---- Постоянные данные браузера ----
// Фиксируем userData в системной папке пользователя:
//   Windows: %APPDATA%\Zirconium
//   Linux:   ~/.config/Zirconium
//   macOS:   ~/Library/Application Support/Zirconium
// Обязательно ДО app.ready: сюда же складываются settings.json,
// passwords.json, партиция persist:zirconium-main и история загрузок.
app.setPath('userData', path.join(app.getPath('appData'), 'Zirconium'));

// ---- Флаги Chromium: производительность и свобода ----

// GPU: аппаратная растеризация и zero-copy текстур (плавные страницы,
// меньше копий кадра в памяти).
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-zero-copy');
// Кэш: осмысленные лимиты вместо агрессивной выгрузки.
app.commandLine.appendSwitch('disk-cache-size', 268435456); // 256 МБ
app.commandLine.appendSwitch('media-cache-size', 134217728); // 128 МБ
// Активное медиа не троттлится в фоне (музыка/видео играют ровно).
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// Захват экрана со системным звуком (Windows loopback).
app.commandLine.appendSwitch('enable-features', 'LoopbackAudioInDisplayMediaCapture');

// ---- Экономия ОЗУ (замерено на 6 вкладках разных сайтов) ----
// 1) --process-per-site: вкладки одного сайта живут в ОДНОМ рендерер-
//    процессе вместо отдельного на каждую. Замер: 1489 → 1034 МБ
//    (−455 МБ, −30%): обычно открыто по несколько вкладок одного
//    сайта (youtube, google, соцсети) — экономия огромная, а между
//    разными сайтами процессы по-прежнему изолированы.
// 2) --enable-low-end-device-mode УДАЛЁН: он включал в Chromium режим
//    «слабого устройства» — 16-битный формат тайлов RGBA_4444 и
//    софтверные пути растеризации, из-за чего картинки и градиенты
//    выглядели постеризованными («ступеньки» цвета). Экономия в −30 МБ
//    того не стоила; основные сбережения даёт process-per-site.
// 3) BackForwardCache отключён: кэш «назад/вперёд» держит ВЕСЬ документ
//    в памяти для мгновенного возврата — на длинных сессиях это сотни
//    МБ. Вернуться можно и так, чуть медленнее, зато память не копится.
app.commandLine.appendSwitch('process-per-site');
app.commandLine.appendSwitch('disable-features', 'BackForwardCache');

// Анти-детект: убираем Blink-признак автоматизации, из-за которого Google,
// YouTube и банки показывают «подозрительный браузер» и капчи.
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');

// Watchdog ставится ДО всего остального: даже ошибка инициализации
// должна закончиться фирменным окном отчёта, а не молчаливым вылетом.
const watchdog = require('./src/main/watchdog');
watchdog.init();

const { registerUiScheme, handleSessionProtocols } = require('./src/main/ui-protocol');
const { configureSession } = require('./src/main/session-policy');
const { setSession: setExtensionsSession, loadExtensions } = require('./src/main/extensions-loader');
const chromeExtensions = require('./src/main/chrome-extensions');
const i18n = require('./src/main/i18n');
const userScripts = require('./src/main/user-scripts');
const quickLinks = require('./src/main/quick-links');
const widgets = require('./src/main/widgets');
const rss = require('./src/main/rss');
const history = require('./src/main/history');
const settings = require('./src/main/settings');
const bookmarks = require('./src/main/bookmarks');
const passwords = require('./src/main/passwords');
const downloads = require('./src/main/downloads');
const adblock = require('./src/main/adblock');
const netlog = require('./src/main/netlog');
const popover = require('./src/main/popover');
const popupLayer = require('./src/main/popup-layer');
const notifications = require('./src/main/notifications');
const updater = require('./src/main/updater');
const extPopup = require('./src/main/ext-popup');
const wm = require('./src/main/window-manager');
const tm = require('./src/main/tab-manager');
const { registerIpc } = require('./src/main/ipc');

// Схемы zr:// (интерфейс) и zirconium:// (служебные страницы) объявляются
// до app.ready — иначе привилегии не применятся.
registerUiScheme();

// Один экземпляр браузера: повторный запуск поднимает уже открытое окно.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  // ---- Открытие локальных .html/.htm (ассоциации файлов Windows) ----
  // Установщик регистрирует .html/.htm за Zirconium (fileAssociations в
  // package.json, иконка build/file-html.ico): двойной клик в Проводнике
  // запускает браузер с путём файла, повторный клик при уже запущенном
  // браузере приходит вторым инстансом — открываем файл вкладкой.
  const HTML_FILE_RE = /\.(html?|xhtml)$/i;
  const htmlFilesFromArgv = (argv, cwd) =>
    (argv || [])
      .filter((a) => typeof a === 'string' && !a.startsWith('-') && HTML_FILE_RE.test(a.trim()))
      .map((a) => {
        const f = a.trim();
        try {
          return path.isAbsolute(f) ? f : path.resolve(cwd || process.cwd(), f);
        } catch {
          return f;
        }
      });
  const openHtmlFiles = (files) => {
    if (!files || !files.length) return;
    const record = wm.getFocusedWindow();
    if (!record || !record.win) return;
    for (const f of files) {
      try {
        tm.createTab(pathToFileURL(f).href, { windowId: record.id, activate: true });
      } catch (err) {
        console.warn('[zirconium] не удалось открыть файл:', err.message);
      }
    }
  };

  // macOS: файлы могут приходить ДО готовности приложения — складываем и
  // открываем при старте.
  let pendingOpenFiles = [];
  app.on('open-file', (event, filePath) => {
    event.preventDefault();
    if (app.isReady()) openHtmlFiles([filePath]);
    else pendingOpenFiles.push(filePath);
  });

  app.on('second-instance', (_event, argv, workingDirectory) => {
    wm.focusMainWindow();
    openHtmlFiles(htmlFilesFromArgv(argv, workingDirectory));
  });

  app.whenReady().then(async () => {
    // Постоянная сессия обычных окон + служебные схемы на ней.
    const mainSession = session.fromPartition(MAIN_PARTITION);
    handleSessionProtocols(mainSession);
    // И на defaultSession (там живут служебные WebContentsView без партиции).
    handleSessionProtocols(session.defaultSession);

    configureSession(mainSession);      // режим максимальной свободы (UA Chrome и т.д.)
    chromeExtensions.init(mainSession); // chrome.* API расширений (до загрузки расширений!)
    setExtensionsSession(mainSession);   // расширения грузятся в постоянную сессию
    await loadExtensions();              // иконки/попапы из /extensions
    userScripts.init();                   // пользовательские JS/CSS по доменам
    quickLinks.init();                    // редактируемые быстрые ссылки стартовой страницы
    widgets.init();                       // виджеты стартовой страницы (заметки, задачи, погода)
    rss.init();                           // виджет новостей RSS (ленты в userData/rss.json)
    history.init();                       // история посещений (Ctrl+H)

    i18n.init();                         // словари locales/*.json (10 языков)
    settings.init();                     // настройки (язык, тема, панель…)
    bookmarks.init();
    passwords.init();                   // safeStorage + passwords.json
    downloads.init(mainSession);         // перехват will-download + история
    adblock.init(mainSession);           // блокировщик рекламы и трекеров
    netlog.hookSession(mainSession);     // сетевые логи
    updater.init();                     // автообновление через GitHub Releases

    registerIpc();                        // мосты main <-> renderer
    popupLayer.init();                   // слой попапов поверх вкладок (меню ⋮, загрузки)
    notifications.init();                // фирменные MD3-тосты (полный экран, курсор, загрузки)
    tm.init();                           // подписки менеджера вкладок (сон, медиа)
    extPopup.init();                     // подписки popup'ов расширений
    popover.init();                      // подписки поповеров (загрузки, щит)
    updater.checkOnStartup();            // проверка обновлений через 5 с после старта

    // «Как в системе»: смена системной темы мгновенно применяется ко всем
    // окнам и служебным страницам (effectiveTheme уезжает пакетом настроек).
    nativeTheme.on('updated', () => settings.broadcast());

    // Инкогнито-партиции: свои перехватчики (загрузки, реклама, логи).
    // Схемы zr:// и zirconium:// на партицию уже повесил window-manager.
    wm.on('session-created', ({ session: incognitoSession }) => {
      downloads.hookSession(incognitoSession);
      adblock.hookSession(incognitoSession);
      netlog.hookSession(incognitoSession);
    });

    const main = wm.createMainWindow();  // BaseWindow + WebContentsView интерфейса
    // Запуск с файлом(.ами) .html/.htm: первая вкладка — файл, остальные —
    // дополнительными вкладками; без файлов — как раньше, домашняя страница.
    const startupFiles = [...pendingOpenFiles, ...htmlFilesFromArgv(process.argv)];
    pendingOpenFiles = [];
    const firstUrl = startupFiles.length
      ? pathToFileURL(startupFiles[0]).href
      : settings.getHomePage();
    tm.createTab(firstUrl, { windowId: main.id, activate: true });
    for (const f of startupFiles.slice(1)) {
      tm.createTab(pathToFileURL(f).href, { windowId: main.id, activate: true });
    }

    console.log(
      `[zirconium] запущен: Electron ${process.versions.electron}, Chromium ${process.versions.chrome}`
    );
    console.log(`[zirconium] издатель: triuzed`);
    console.log(`[zirconium] данные браузера: ${app.getPath('userData')}`);
    console.log(`[zirconium] язык интерфейса: ${i18n.payload().lang}`);
    console.log(`[zirconium] стиль: ${settings.get().uiStyle}, тема: ${settings.effectiveTheme()}`);
  });

  app.on('window-all-closed', () => app.quit());
}

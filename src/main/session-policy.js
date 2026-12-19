'use strict';

/**
 * SessionPolicy — режим максимальной свободы.
 *
 * 1. User-Agent подменяется на десктопный Chrome под Windows. Версия Chromium
 *    берётся из установленного Electron, чтобы строка UA не расходилась с
 *    реальными возможностями движка (сайты проверяют это).
 * 2. Все permission-запросы (микрофон, камера, уведомления и т.д.) разрешаются.
 * 3. getDisplayMedia отдаёт первый экран + системный звук ('loopback').
 * 4. CSP и X-Frame-Options срезаются со всех ответов — инъекции скриптов
 *    и стилей, а также кросс-доменные вставки не блокируются.
 */

const { app, desktopCapturer } = require('electron');

// Единая постоянная сессия обычных окон (см. main.js).
const MAIN_PARTITION = 'persist:zirconium-main';

// Подмена User-Agent: {version} заменяется на версию Chromium из Electron.
const CHROME_UA_TEMPLATE =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{version} Safari/537.36';

// Захотите жестко зафиксировать строку — впишите её сюда (тогда шаблон игнорируется).
const USER_AGENT_OVERRIDE = null;

const STRIPPED_HEADERS = [
  'content-security-policy',
  'content-security-policy-report-only',
  'x-frame-options',
];

function buildChromeUserAgent(targetSession) {
  if (USER_AGENT_OVERRIDE) return USER_AGENT_OVERRIDE;
  const chromeVersion = (targetSession.getUserAgent().match(/Chrome\/([\d.]+)/) || [])[1];
  return CHROME_UA_TEMPLATE.replace('{version}', chromeVersion || '131.0.0.0');
}

function configureSession(targetSession) {
  const userAgent = buildChromeUserAgent(targetSession);
  targetSession.setUserAgent(userAgent, 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7');
  app.userAgentFallback = userAgent;
  console.log(`[zirconium] User-Agent: ${userAgent}`);

  // Микрофон, камера, геолокация, уведомления и прочее — всегда разрешаем.
  targetSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(true));
  targetSession.setPermissionCheckHandler(() => true);

  // Захват экрана (getDisplayMedia): первый экран + системный звук.
  // 'loopback' захватывает звук всей системы; поддерживается на Windows.
  targetSession.setDisplayMediaRequestHandler((request, callback) => {
    desktopCapturer
      .getSources({ types: ['screen', 'window'] })
      .then((sources) => {
        const screen = sources.find((s) => s.id.startsWith('screen:')) || sources[0];
        // Нет источников — отказ (null), иначе отдаём экран со звуком.
        callback(screen ? { video: screen, audio: 'loopback' } : null);
      })
      .catch(() => callback(null));
  });

  // Свобода инъекций: срезаем CSP и X-Frame-Options со всех ответов.
  targetSession.webRequest.onHeadersReceived((details, callback) => {
    const headers = details.responseHeaders;
    if (headers) {
      for (const name of Object.keys(headers)) {
        if (STRIPPED_HEADERS.includes(name.toLowerCase())) delete headers[name];
      }
    }
    callback({ responseHeaders: headers });
  });
}

module.exports = { MAIN_PARTITION, configureSession };

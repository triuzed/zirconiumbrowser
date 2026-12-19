'use strict';

/**
 * UiProtocol — локальные привилегированные схемы браузера.
 *
 *   zr://ui/<файл>          — файлы интерфейса из src/renderer/ (шапка, вкладки,
 *                            поповеры загрузок, краш-окно, ассеты)
 *   zirconium://newtab/    — фирменная страница «Новая вкладка» (вкладкой)
 *   zirconium://settings/  — настройки (вкладкой)
 *   zirconium://downloads/ — менеджер загрузок: поиск по истории (вкладкой)
 *   zirconium://history/   — история посещений (вкладкой)
 *   zirconium://netlog/    — сетевые логи (вкладкой)
 *   zirconium://crash/     — краш-экран вкладки после падения рендер-процесса
 *
 * Схемы стандартные (standard + secure): снимают file://-ограничения —
 * работают ES-модули и fetch, CSP не навязывается. Обработчики вешаются
 * на каждую сессию (обычную и все Инкогнито-партиции), чтобы служебные
 * страницы открывались в любом окне.
 */

const fs = require('fs');
const path = require('path');
const { protocol } = require('electron');

const RENDERER_ROOT = path.join(__dirname, '..', 'renderer');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

// Вызывать ДО app.ready.
function registerUiScheme() {
  protocol.registerSchemesAsPrivileged([
    { scheme: 'zr', privileges: { standard: true, secure: true, supportFetchAPI: true } },
    { scheme: 'zirconium', privileges: { standard: true, secure: true, supportFetchAPI: true } },
  ]);
}

// Вызывать ПОСЛЕ app.ready — для каждой сессии (default + Инкогнито-партиции).
function handleSessionProtocols(targetSession) {
  targetSession.protocol.handle('zr', (request) => serveUi(request));
  targetSession.protocol.handle('zirconium', (request) => servePages(request));
}

/** zr://ui/<файл> -> src/renderer/<файл> */
function serveUi(request) {
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return new Response('Bad request', { status: 400 });
  }
  if (url.host !== 'ui') return new Response('Not found', { status: 404 });
  return sendFile(mapPath(url.pathname));
}

/** zirconium://<host>/ (+ их ассеты по pathname) */
function servePages(request) {
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return new Response('Bad request', { status: 400 });
  }
  const pages = {
    newtab: 'newtab.html',
    settings: 'settings.html',
    downloads: 'downloads.html',
    history: 'history.html',
    netlog: 'netlog.html',
    crash: 'crash.html',
  };
  const page = pages[url.host];
  if (!page) return new Response('Not found', { status: 404 });
  const filePath =
    url.pathname === '/' || url.pathname === ''
      ? path.join(RENDERER_ROOT, page)
      : mapPath(url.pathname);
  return sendFile(filePath);
}

function mapPath(pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  return path.normalize(path.join(RENDERER_ROOT, rel));
}

function sendFile(filePath) {
  // защита от выхода за пределы каталога интерфейса (path traversal)
  if (!filePath.startsWith(RENDERER_ROOT + path.sep)) {
    return new Response('Forbidden', { status: 403 });
  }
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return new Response('Not found', { status: 404 });
  }
  const ext = path.extname(filePath).toLowerCase();
  // HTML отдаём с инжектом фона под текущую тему: первая же отрисовка
  // документа тёмная, ещё ДО загрузки внешних стилей (md3.css/style.css).
  // Без этого новая вкладка/настройки вспыхивали белым на 1–4 кадра (FOUC).
  if (ext === '.html' || ext === '.htm') {
    let html;
    try {
      html = fs.readFileSync(filePath, 'utf8');
    } catch {
      return new Response('Not found', { status: 404 });
    }
    const bg = pageBaseColor();
    if (bg) {
      const styleTag = `<style>html{background:${bg}}</style>`;
      if (/<head[^>]*>/i.test(html)) {
        html = html.replace(/<head([^>]*)>/i, (m) => `${m}\n${styleTag}`);
      } else {
        html = styleTag + html;
      }
    }
    return new Response(html, {
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  }
  const body = fs.readFileSync(filePath);
  const mime = MIME[ext] || 'application/octet-stream';
  return new Response(body, { headers: { 'content-type': mime } });
}

/** Цвет фона страницы до первой отрисовки — под тему и стиль. */
function pageBaseColor() {
  try {
    // настройки лениво: обработчик выполняется уже после app.ready
    const settings = require('./settings');
    const light = settings.effectiveTheme() === 'light';
    if (settings.get().uiStyle === 'classic') return light ? '#ffffff' : '#202124';
    return light ? '#f8f9fa' : '#111214';
  } catch {
    return '#111214';
  }
}

module.exports = { registerUiScheme, handleSessionProtocols, RENDERER_ROOT };

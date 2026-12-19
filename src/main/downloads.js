'use strict';

/**
 * Downloads — менеджер загрузок Zirconium.
 *
 * Перехват session.on('will-download'):
 *   - путь: папка из настроек (или системные «Загрузки»), имя дублируется
 *     file (1).zip; режим «всегда спрашивать» — dialog.showSaveDialog;
 *   - пауза / продолжение / отмена (DownloadItem API);
 *   - скорость: дельта байт между тиками обновления.
 *
 * Интерфейс:
 *   - кнопка в шапке с круговым прогрессом активных загрузок (zr:downloads-ring);
 *   - поповер у кнопки (zr://ui/downloads-popover.html): активные + недавние,
 *     управление и «Открыть папку»; при старте скачивания выезжает сам
 *     (настройка downloadsAutoPopover);
 *   - страница zirconium://downloads: поиск по истории, очистка.
 *
 * История: userData/downloads-history.json (до 500 записей).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app, dialog, shell, BrowserWindow } = require('electron');
const wm = require('./window-manager');
const settings = require('./settings');
const popover = require('./popover');
const notifications = require('./notifications');

const HISTORY_LIMIT = 500;
const POPOVER_W = 400;
const POPOVER_H = 460;

const records = new Map(); // id -> активная загрузка (с item)
let history = []; // завершённые/отменённые записи
let historyFile = null;
let ringThrottle = null;

// webContents.id -> следующий download этого содержимого должен показать
// диалог «Сохранить как» (запрос из контекстного меню: ссылка/картинка/медиа).
const saveAsRequests = new Set();

/** «Сохранить ссылку/изображение как…» из контекстного меню страницы. */
function requestSaveAsFor(webContentsId) {
  saveAsRequests.add(webContentsId);
  // страховка: если скачивание так и не началось, запрос не висит вечно
  setTimeout(() => saveAsRequests.delete(webContentsId), 15000);
}

// ---------- история ----------

function initHistory() {
  historyFile = path.join(app.getPath('userData'), 'downloads-history.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
    history = Array.isArray(parsed.items)
      ? parsed.items.filter((x) => x && typeof x.filename === 'string' && typeof x.path === 'string')
      : [];
  } catch {
    history = [];
  }
}

function saveHistory() {
  try {
    fs.mkdirSync(path.dirname(historyFile), { recursive: true });
    fs.writeFileSync(historyFile, JSON.stringify({ version: 1, items: history }, null, 2));
  } catch (err) {
    console.warn(`[zirconium] downloads: история не сохранена: ${err.message}`);
  }
}

function pushHistory(record) {
  history.unshift({
    id: record.id,
    filename: record.filename,
    path: record.path,
    received: record.received,
    total: record.total,
    state: record.state,
    startedAt: record.startedAt,
    finishedAt: Date.now(),
  });
  history = history.slice(0, HISTORY_LIMIT);
  saveHistory();
}

// ---------- пути ----------

function downloadsDir() {
  const custom = settings.get().downloadsDir;
  if (custom) {
    try {
      fs.mkdirSync(custom, { recursive: true });
      return custom;
    } catch {
      /* недоступна — откат на системную */
    }
  }
  let dir = app.getPath('downloads');
  const home = app.getPath('home');
  if (dir === home) dir = path.join(home, 'Downloads'); // не мусорим в $HOME
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    /* путь всё равно будет использован */
  }
  return dir;
}

/** Уникальное имя файла: file (1).ext, file (2).ext… */
function uniquePath(name) {
  const safe = (name || 'file').replace(/[\\/:*?"<>|]/g, '_').slice(0, 120) || 'file';
  const dir = downloadsDir();
  let target = path.join(dir, safe);
  if (!fs.existsSync(target)) return target;
  const ext = path.extname(safe);
  const base = path.basename(safe, ext);
  for (let i = 1; i < 1000; i++) {
    target = path.join(dir, `${base} (${i})${ext}`);
    if (!fs.existsSync(target)) return target;
  }
  return path.join(dir, `${base}-${Date.now()}${ext}`);
}

// ---------- перехват скачиваний ----------

function hookSession(targetSession) {
  targetSession.on('will-download', async (_event, item, webContents) => {
    const record = wm.getByWebContentsId(webContents ? webContents.id : -1);
    const mainWin = wm.getMainWindow();
    const winId = record ? record.id : mainWin ? mainWin.id : null;
    if (winId == null) return;

    let savePath;
    const wantSaveAs =
      settings.get().downloadsAlwaysAsk ||
      (webContents && saveAsRequests.delete(webContents.id)); // контекст-меню «Сохранить как»
    if (wantSaveAs) {
      const win = BrowserWindow.fromId(winId);
      const chosen = await dialog.showSaveDialog(win, {
        defaultPath: path.join(downloadsDir(), item.getFilename()),
      });
      if (chosen.canceled || !chosen.filePath) {
        item.cancel();
        return;
      }
      savePath = chosen.filePath;
    } else {
      savePath = uniquePath(item.getFilename());
    }
    item.setSavePath(savePath);

    const id = crypto.randomUUID();
    const entry = {
      id,
      winId,
      filename: path.basename(savePath),
      path: savePath,
      received: 0,
      total: item.getTotalBytes(),
      state: 'progressing', // progressing | paused | completed | cancelled | interrupted
      startedAt: Date.now(),
      speed: 0, // байт/сек
      item, // живая ссылка на DownloadItem
      lastTick: { at: Date.now(), received: 0 },
    };
    records.set(id, entry);

    item.on('updated', (_e, state) => {
      entry.received = item.getReceivedBytes();
      const now = Date.now();
      const dt = (now - entry.lastTick.at) / 1000;
      if (dt >= 0.4) {
        entry.speed = Math.max(0, (entry.received - entry.lastTick.received) / dt);
        entry.lastTick = { at: now, received: entry.received };
      }
      if (state === 'interrupted') entry.state = 'interrupted';
      broadcastRing();
    });
    item.once('done', (_e, state) => {
      entry.received = item.getReceivedBytes();
      entry.speed = 0;
      entry.item = null;
      entry.state =
        state === 'completed' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'interrupted';
      records.delete(id);
      pushHistory(entry);
      broadcastRing();
      console.log(`[zirconium] downloads: ${entry.filename} — ${entry.state}`);
      // Фирменное уведомление о завершении (отменённые пользователем молчим)
      if (state === 'completed' || state === 'interrupted') {
        notifications.notifyDownload(winId, { filename: entry.filename, state });
      }
    });

    // Панель загрузок выезжает сама (если не отключено в настройках)
    if (settings.get().downloadsAutoPopover && winId != null) {
      if (!popover.isOpen(winId, 'downloads')) {
        const win = wm.getWin(winId);
        if (win) {
          const [w] = win.getContentSize();
          popover.toggle(winId, 'downloads', 'zr://ui/downloads-popover.html', w - 120, {
            width: POPOVER_W,
            height: POPOVER_H,
          });
        }
      }
    }
    broadcastRing();
  });
}

// ---------- кольцо прогресса на кнопке ----------

function ring() {
  let active = 0;
  let received = 0;
  let total = 0;
  let knownTotal = 0;
  for (const r of records.values()) {
    if (r.state === 'progressing' || r.state === 'paused') {
      active++;
      received += r.received;
      total += r.total;
      if (r.total > 0) knownTotal += r.total;
    }
  }
  const percent = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0;
  return { active, percent, indeterminate: active > 0 && knownTotal === 0 };
}

function broadcastRing() {
  const data = ring();
  const payload = { ...data, count: records.size };
  for (const record of wm.getAll()) {
    const ui = record.uiView && record.uiView.webContents;
    if (ui && !ui.isDestroyed()) ui.send('zr:downloads-ring', payload);
  }
  if (ringThrottle) clearTimeout(ringThrottle);
  ringThrottle = setTimeout(broadcastRingSilent, 1200); // скорость обновляется тиками
}

function broadcastRingSilent() {
  if (!records.size) return;
  broadcastRing();
}

// ---------- API для поповера и страницы загрузок ----------

function publicEntry(r, live) {
  const entry = {
    id: r.id,
    filename: r.filename,
    path: r.path,
    received: r.received,
    total: r.total,
    state: r.state,
    startedAt: r.startedAt,
    speed: r.speed || 0,
  };
  if (live && r.item) {
    try {
      const paused = r.item.isPaused();
      entry.canPause = r.state === 'progressing' && !paused;
      entry.canResume = paused && r.item.canResume();
      entry.canCancel = true;
    } catch {
      // item завершён/отменён — методы уже недоступны
      entry.canPause = false;
      entry.canResume = false;
      entry.canCancel = false;
    }
  }
  return entry;
}

/** Активные загрузки окна + недавняя история (для поповера). */
function itemsFor(winId) {
  const active = [...records.values()]
    .filter((r) => !winId || r.winId === winId)
    .sort((a, b) => b.startedAt - a.startedAt)
    .map((r) => publicEntry(r, true));
  const recent = history.slice(0, 8).map((r) => ({ ...r, speed: 0 }));
  return { active, recent, ring: ring() };
}

/** Вся история (для страницы zirconium://downloads). */
function allHistory() {
  const active = [...records.values()]
    .sort((a, b) => b.startedAt - a.startedAt)
    .map((r) => publicEntry(r, true));
  return { active, history, ring: ring() };
}

function clearHistory() {
  history = [];
  saveHistory();
  return { ok: true };
}

// ---------- действия ----------

function pause(id) {
  const r = records.get(id);
  if (r && r.item) {
    try {
      if (!r.item.isPaused()) r.item.pause();
      r.state = r.item.isPaused() ? 'paused' : r.state;
      r.speed = 0;
      broadcastRing();
    } catch {
      // item уже завершился — состояние обновит событие done
    }
  }
  return { ok: true };
}

function resume(id) {
  const r = records.get(id);
  if (r && r.item) {
    try {
      if (r.item.isPaused()) r.item.resume();
      r.state = 'progressing';
      r.lastTick = { at: Date.now(), received: r.received };
      broadcastRing();
    } catch {
      /* item уже завершился */
    }
  }
  return { ok: true };
}

function cancel(id) {
  const r = records.get(id);
  if (r && r.item) {
    try {
      r.item.cancel(); // событие done переведёт в cancelled и уйдёт в историю
    } catch {
      records.delete(id);
      broadcastRing();
    }
  } else if (r) {
    records.delete(id);
    broadcastRing();
  }
  return { ok: true };
}

function showInFolder(id) {
  const r = records.get(id) || history.find((h) => h.id === id);
  if (!r) return { ok: false, error: 'not found' };
  if (fs.existsSync(r.path)) shell.showItemInFolder(r.path);
  else shell.openPath(downloadsDir());
  return { ok: true };
}

function openFile(id) {
  const r = records.get(id) || history.find((h) => h.id === id);
  if (!r || !fs.existsSync(r.path)) return { ok: false, error: 'file not ready' };
  shell.openPath(r.path);
  return { ok: true };
}

/** Открыть/закрыть поповер загрузок у кнопки в шапке. */
function togglePopover(winId, anchorX) {
  return popover.toggle(winId, 'downloads', 'zr://ui/downloads-popover.html', anchorX, {
    width: POPOVER_W,
    height: POPOVER_H,
  });
}

/** Диалог выбора папки загрузок (Настройки → Загрузки). */
function chooseFolder(parentWindowId) {
  const win = parentWindowId ? BrowserWindow.fromId(parentWindowId) : null;
  return dialog
    .showOpenDialog(win, {
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: downloadsDir(),
    })
    .then((result) => {
      if (result.canceled || !result.filePaths.length) return { ok: false, canceled: true };
      settings.patch({ downloadsDir: result.filePaths[0] });
      return { ok: true, dir: result.filePaths[0] };
    })
    .catch((err) => ({ ok: false, error: err.message }));
}

/** Конфигурация раздела «Загрузки» в настройках. */
function config() {
  const s = settings.get();
  return {
    dir: downloadsDir(),
    systemDir: app.getPath('downloads'),
    alwaysAsk: s.downloadsAlwaysAsk,
    autoPopover: s.downloadsAutoPopover,
  };
}

function init(mainSession) {
  initHistory();
  if (mainSession) hookSession(mainSession);
  console.log(`[zirconium] downloads: папка ${downloadsDir()}, история ${history.length}`);
}

module.exports = {
  init,
  hookSession,
  requestSaveAsFor,
  itemsFor,
  allHistory,
  clearHistory,
  pause,
  resume,
  cancel,
  showInFolder,
  openFile,
  togglePopover,
  chooseFolder,
  config,
};

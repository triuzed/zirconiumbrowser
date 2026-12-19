'use strict';

/**
 * ExtensionsLoader — расширения Chrome из /extensions.
 *
 * Возможности Этапа 3:
 *   - список всех расширений папки (включая отключённые);
 *   - тумблер Вкл/Выкл (session.loadExtension / removeExtension,
 *     состояние сохраняется в userData/extensions-state.json);
 *   - удаление (выгрузка + удаление папки);
 *   - установка из .zip / .crx перетаскиванием в настройки — архив
 *     распаковывается в /extensions и подгружается сразу, без перезапуска.
 *
 * Из manifest.json достаём имя, версию, описание, лучшую иконку
 * (icons["256"]/["128"]/… или action.default_icon, конвертируем в data URL)
 * и action.default_popup (MV3) / browser_action.default_popup (MV2).
 *
 * Расширения живут в постоянной сессии persist:zirconium-main:
 * в окнах Инкогнито они не подгружаются (изоляция Инкогнито),
 * поэтому иконки в шапке Инкогнито не показываются.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app } = require('electron');
const wm = require('./window-manager');
const { extractArchive, readManifestFromArchive } = require('./zip');

const EXTENSIONS_DIR = path.join(__dirname, '..', '..', 'extensions');

const ICON_SIZES = ['256', '128', '96', '64', '48', '32', '16']; // порядок качества
const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
};

let targetSession = null;
let meta = []; // [{ id, dir, name, version, description, icon, popupPath, enabled }]

// ---------- состояние Вкл/Выкл (переживает перезапуск) ----------

function stateFile() {
  return path.join(app.getPath('userData'), 'extensions-state.json');
}

function readDisabledList() {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    return Array.isArray(parsed.disabled) ? parsed.disabled.map(String) : [];
  } catch {
    return [];
  }
}

function writeDisabledList(list) {
  try {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
    fs.writeFileSync(stateFile(), JSON.stringify({ version: 1, disabled: list }, null, 2));
  } catch (err) {
    console.warn(`[zirconium] extensions: не сохранено состояние: ${err.message}`);
  }
}

// ---------- иконки и метаданные ----------

function fileToDataUrl(filePath) {
  try {
    const buf = fs.readFileSync(filePath);
    const mime = MIME[path.extname(filePath).toLowerCase()] || 'image/png';
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

/** Лучшая иконка манифеста: icons[256/128/…] или action.default_icon. */
function pickIcon(extPath, manifest) {
  const icons = manifest.icons || {};
  for (const size of ICON_SIZES) {
    if (icons[size]) return fileToDataUrl(path.join(extPath, icons[size]));
  }
  const action = manifest.action || manifest.browser_action || {};
  const di = action.default_icon;
  if (typeof di === 'string' && di) return fileToDataUrl(path.join(extPath, di));
  if (di && typeof di === 'object') {
    for (const size of ICON_SIZES) {
      if (di[size]) return fileToDataUrl(path.join(extPath, di[size]));
    }
  }
  return null;
}

/** Читаем manifest.json папки; при ошибке возвращает {}. */
function readManifest(extPath) {
  try {
    return JSON.parse(fs.readFileSync(path.join(extPath, 'manifest.json'), 'utf8'));
  } catch {
    return {};
  }
}

function buildMeta(extPath, ext, enabled) {
  const manifest = readManifest(extPath);
  const action = manifest.action || manifest.browser_action || {};
  const popupPath = action.default_popup ? String(action.default_popup).replace(/^\//, '') : null;
  return {
    id: ext ? ext.id : null, // id назначает Chromium: chrome-extension://<id>/...
    dir: path.basename(extPath),
    name: manifest.name || (ext && ext.name) || path.basename(extPath),
    version: manifest.version || '',
    description: manifest.description || '',
    icon: pickIcon(extPath, manifest),
    popupPath,
    enabled: !!enabled,
  };
}

/** Список папок расширений в /extensions (порядок алфавитный). */
function listExtensionDirs() {
  if (!fs.existsSync(EXTENSIONS_DIR)) return [];
  return fs
    .readdirSync(EXTENSIONS_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(EXTENSIONS_DIR, e.name, 'manifest.json')))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b, 'ru'));
}

// ---------- загрузка при старте ----------

function setSession(session) {
  targetSession = session;
}

async function loadExtensions() {
  if (!targetSession) return;
  meta = [];
  if (app.isPackaged) {
    console.log('[zirconium] extensions: упакованная сборка — загрузка пропущена');
    return;
  }
  if (!fs.existsSync(EXTENSIONS_DIR)) fs.mkdirSync(EXTENSIONS_DIR, { recursive: true });

  const disabled = readDisabledList();
  for (const dir of listExtensionDirs()) {
    const extPath = path.join(EXTENSIONS_DIR, dir);
    if (disabled.includes(dir)) {
      meta.push(buildMeta(extPath, null, false)); // выключено — не грузим
      continue;
    }
    try {
      const ext = await targetSession.loadExtension(extPath, { allowFileAccess: true });
      meta.push(buildMeta(extPath, ext, true));
      const m = meta[meta.length - 1];
      console.log(`[zirconium] extensions: загружено "${m.name}"${m.popupPath ? ' (popup)' : ''}`);
    } catch (err) {
      console.warn(`[zirconium] extensions: ${dir} — ${err.message}`);
      // сломанное расширение показываем выключенным, чтобы можно было удалить
      meta.push(buildMeta(extPath, null, false));
    }
  }
  broadcast();
}

// ---------- управление (Настройки → Расширения) ----------

async function enableExtension(dir) {
  if (!targetSession) return { ok: false, error: 'сессия недоступна' };
  const extPath = path.join(EXTENSIONS_DIR, dir);
  if (!fs.existsSync(path.join(extPath, 'manifest.json'))) {
    return { ok: false, error: 'manifest.json не найден' };
  }
  try {
    const ext = await targetSession.loadExtension(extPath, { allowFileAccess: true });
    const item = meta.find((m) => m.dir === dir);
    const fresh = buildMeta(extPath, ext, true);
    if (item) Object.assign(item, fresh);
    else meta.push(fresh);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  writeDisabledList(readDisabledList().filter((d) => d !== dir));
  broadcast();
  return { ok: true };
}

function disableExtension(dir) {
  if (!targetSession) return { ok: false, error: 'сессия недоступна' };
  const item = meta.find((m) => m.dir === dir && m.enabled && m.id);
  if (item) {
    try {
      targetSession.removeExtension(item.id);
    } catch (err) {
      return { ok: false, error: err.message };
    }
    Object.assign(item, buildMeta(path.join(EXTENSIONS_DIR, dir), null, false));
  }
  const disabled = readDisabledList();
  if (!disabled.includes(dir)) disabled.push(dir);
  writeDisabledList(disabled);
  broadcast();
  return { ok: true };
}

function removeExtension(dir) {
  const extPath = path.join(EXTENSIONS_DIR, dir);
  if (!extPath.startsWith(EXTENSIONS_DIR + path.sep)) return { ok: false, error: 'запрещено' };
  const item = meta.find((m) => m.dir === dir);
  if (item && item.enabled && item.id && targetSession) {
    try {
      targetSession.removeExtension(item.id);
    } catch {
      /* расширение могло уже выгрузиться */
    }
  }
  try {
    fs.rmSync(extPath, { recursive: true, force: true });
  } catch (err) {
    return { ok: false, error: err.message };
  }
  meta = meta.filter((m) => m.dir !== dir);
  writeDisabledList(readDisabledList().filter((d) => d !== dir));
  broadcast();
  return { ok: true };
}

/** Безопасное имя папки из имени расширения/файла. */
function safeDirName(base) {
  const clean = (base || 'extension')
    .replace(/[^a-zA-Z0-9а-яА-Я._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 48);
  let name = clean || 'extension';
  let suffix = 2;
  while (fs.existsSync(path.join(EXTENSIONS_DIR, name))) {
    name = `${clean}-${suffix++}`;
  }
  return name;
}

/**
 * Установка расширения из .zip / .crx:
 *   1) читаем manifest из архива (без полной распаковки);
 *   2) распаковываем во временную папку ВНУТРИ /extensions (тот же диск);
 *   3) переносим папку с manifest.json в /extensions/<имя>;
 *   4) подгружаем в сессию сразу, без перезапуска.
 */
async function installFromArchive(archivePath) {
  if (!targetSession) return { ok: false, error: 'сессия недоступна' };
  let buffer;
  try {
    buffer = fs.readFileSync(archivePath);
  } catch (err) {
    return { ok: false, error: `не удалось прочитать файл: ${err.message}` };
  }

  let parsed;
  try {
    parsed = readManifestFromArchive(buffer);
  } catch (err) {
    return { ok: false, error: `архив повреждён или не поддерживается: ${err.message}` };
  }
  if (!parsed || !parsed.manifest || !parsed.manifest.name) {
    return { ok: false, error: 'в архиве нет корректного manifest.json — это не расширение' };
  }

  const dirName = safeDirName(parsed.manifest.name);
  const tmpDir = path.join(EXTENSIONS_DIR, `.install-${crypto.randomUUID().slice(0, 8)}`);
  try {
    fs.mkdirSync(EXTENSIONS_DIR, { recursive: true });
    fs.mkdirSync(tmpDir);
    extractArchive(buffer, tmpDir);

    const srcDir = parsed.rootDir ? path.join(tmpDir, parsed.rootDir) : tmpDir;
    if (!fs.existsSync(path.join(srcDir, 'manifest.json'))) {
      throw new Error('manifest.json не найден в распакованном архиве');
    }
    fs.renameSync(srcDir, path.join(EXTENSIONS_DIR, dirName));

    const ext = await targetSession.loadExtension(path.join(EXTENSIONS_DIR, dirName), {
      allowFileAccess: true,
    });
    const fresh = buildMeta(path.join(EXTENSIONS_DIR, dirName), ext, true);
    meta.push(fresh);
    broadcast();
    console.log(`[zirconium] extensions: установлено "${fresh.name}" из ${path.basename(archivePath)}`);
    return { ok: true, name: fresh.name };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    // временные файлы не оставляем в любом случае
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* папки могло уже не быть */
    }
  }
}

// ---------- доступ ----------

function getExtensionsMeta() {
  return meta;
}

/** URL popup'а расширения (chrome-extension://<id>/<popup>) или null. */
function getPopupUrl(extId) {
  const m = meta.find((x) => x.id === extId && x.enabled);
  return m && m.popupPath ? `chrome-extension://${m.id}/${m.popupPath}` : null;
}

/** Рассылка списка расширений всем НЕ-Инкогнито интерфейсам и странице настроек. */
function broadcast() {
  const items = meta.map((m) => ({ ...m }));
  for (const record of wm.getAll()) {
    if (record.isIncognito) continue;
    const ui = record.uiView && record.uiView.webContents;
    if (ui && !ui.isDestroyed()) ui.send('zr:extensions', { items });
  }
  // Открытая страница настроек обновляет свой список расширений.
  try {
    const tm = require('./tab-manager'); // лениво — без цикла на загрузке
    tm.sendToPages('zr:extensions-changed', { items }, { scheme: 'zirconium' });
  } catch {
    /* tab-manager ещё не инициализирован */
  }
}

module.exports = {
  EXTENSIONS_DIR,
  setSession,
  loadExtensions,
  enableExtension,
  disableExtension,
  removeExtension,
  installFromArchive,
  getExtensionsMeta,
  getPopupUrl,
};

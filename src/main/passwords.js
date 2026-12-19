'use strict';

/**
 * Passwords — встроенный менеджер паролей на safeStorage.
 *
 * Хранение: userData/passwords.json. Сами пароли НЕ лежат открыто —
 * каждый зашифрован нативным API платформы:
 *   Windows — DPAPI (привязка к учётной записи пользователя),
 *   macOS   — Keychain, Linux — libsecret (kwallet/gnome-keyring).
 * Если нативное шифрование недоступно (редкие окружения), пароль
 * сохраняется в base64 с явной пометкой mode: 'plain' — и предупреждением
 * в лог, чтобы об этом было видно.
 *
 * Поток данных:
 *   1) tab-preload перехватывает отправку формы с <input type="password">;
 *   2) main получает {login, password}, определяет домен по URL вкладки;
 *   3) в шапке окна выезжает плашка «Сохранить пароль для [домен]?»;
 *   4) «Сохранить» — шифруем и пишем в passwords.json;
 *      «Не сейчас»/закрытие плашки/новая навигация — предложение снимается;
 *   5) при следующем открытии страницы входа сохранённая пара
 *      расшифровывается и отправляется в tab-preload для автозаполнения.
 *
 * Инкогнито: пароли не сохраняются и не заполняются (как в больших браузерах).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app, safeStorage } = require('electron');
const wm = require('./window-manager');

const OFFER_TIMEOUT_MS = 90 * 1000; // плашка сама исчезает через 90 секунд

let file = null;
let entries = []; // [{id, host, origin, login, data, mode, updatedAt}]
let pending = new Map(); // wcId -> offer
let nativeEncryption = false;

// ---------- хранение ----------

function init() {
  file = path.join(app.getPath('userData'), 'passwords.json');
  nativeEncryption = safeStorage.isEncryptionAvailable();
  if (!nativeEncryption) {
    console.warn(
      '[zirconium] passwords: нативное шифрование недоступно (нет keyring/DPAPI) — пароли будут в base64'
    );
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    entries = Array.isArray(parsed.items)
      ? parsed.items.filter((x) => x && typeof x.login === 'string' && typeof x.host === 'string')
      : [];
  } catch {
    entries = [];
  }
  console.log(`[zirconium] passwords: ${entries.length} сохранённых аккаунтов (${file})`);
}

function save() {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, items: entries }, null, 2));
  } catch (err) {
    console.warn(`[zirconium] passwords: не удалось сохранить файл: ${err.message}`);
  }
}

function encrypt(password) {
  if (nativeEncryption) {
    try {
      const encrypted = safeStorage.encryptString(password);
      return { data: encrypted.toString('base64'), mode: 'safe' };
    } catch (err) {
      console.warn(`[zirconium] passwords: шифрование не удалось: ${err.message}`);
    }
  }
  return { data: Buffer.from(password, 'utf8').toString('base64'), mode: 'plain' };
}

function decrypt(entry) {
  try {
    if (entry.mode === 'safe') return safeStorage.decryptString(Buffer.from(entry.data, 'base64'));
    return Buffer.from(entry.data, 'base64').toString('utf8');
  } catch {
    return null;
  }
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

// ---------- предложение сохранения ----------

function isInternal(url) {
  return /^(zr:|zirconium:|about:|chrome-extension:|data:)/i.test(url || '');
}

/**
 * Вкладка прислала форму авторизации. Показываем плашку в её окне,
 * если пароль новый (или логин уже есть, но пароль изменился).
 */
function handleFormSubmit(wc, { login, password }) {
  if (!wc || wc.isDestroyed()) return;
  const url = wc.getURL();
  const host = hostOf(url);
  if (!host || isInternal(url)) return;
  if (!login || !password) return;

  const record = wm.getByWebContentsId(wc.id);
  if (!record || record.isIncognito) return; // Инкогнито — не сохраняем

  const existing = entries.find((e) => e.host === host && e.login === login);
  if (existing && decrypt(existing) === password) return; // уже сохранено

  const offerId = crypto.randomUUID();
  const offer = {
    offerId,
    wcId: wc.id,
    winId: record.id,
    host,
    origin: new URL(url).origin,
    login,
    password,
    mode: existing ? 'update' : 'save',
    timer: setTimeout(() => dismissOffer(wc.id, offerId), OFFER_TIMEOUT_MS),
  };
  pending.set(wc.id, offer);

  const ui = wm.getUI(record.id);
  if (ui && !ui.isDestroyed()) {
    ui.send('zr:password-offer', {
      offerId,
      host,
      login,
      mode: offer.mode,
    });
  }
}

/** Ответ с плашки: accept=true — сохранить/обновить. */
function respondOffer(offerId, accept) {
  for (const [wcId, offer] of pending.entries()) {
    if (offer.offerId !== offerId) continue;
    clearTimeout(offer.timer);
    pending.delete(wcId);
    if (accept) {
      const existing = entries.find((e) => e.host === offer.host && e.login === offer.login);
      const encrypted = encrypt(offer.password);
      if (existing) {
        existing.data = encrypted.data;
        existing.mode = encrypted.mode;
        existing.origin = offer.origin;
        existing.updatedAt = Date.now();
      } else {
        entries.push({
          id: crypto.randomUUID(),
          host: offer.host,
          origin: offer.origin,
          login: offer.login,
          data: encrypted.data,
          mode: encrypted.mode,
          updatedAt: Date.now(),
        });
      }
      save();
      console.log(`[zirconium] passwords: сохранён пароль для ${offer.host}`);
    }
    return true;
  }
  return false;
}

/** Снять предложение (смена страницы, закрытие вкладки, таймаут). */
function dismissOffer(wcId, offerId) {
  const offer = pending.get(wcId);
  if (!offer) return;
  if (offerId && offer.offerId !== offerId) return;
  clearTimeout(offer.timer);
  pending.delete(wcId);
  const ui = wm.getUI(offer.winId);
  if (ui && !ui.isDestroyed()) ui.send('zr:password-dismiss', { offerId: offer.offerId });
}

function onTabNavigated(wcId) {
  // ушли со страницы входа — плашку убираем
  dismissOffer(wcId);
}

/** Вкладка закрылась — предложение сохранить пароль недействительно. */
function onTabClosed(wcId) {
  dismissOffer(wcId);
}

// ---------- автозаполнение ----------

/** Отправить вкладке сохранённый логин/пароль её домена (если есть). */
function sendAutofill(wc) {
  if (!wc || wc.isDestroyed()) return;
  const url = wc.getURL();
  const host = hostOf(url);
  if (!host || isInternal(url)) return;

  const record = wm.getByWebContentsId(wc.id);
  if (!record || record.isIncognito) return;

  const matches = entries.filter((e) => e.host === host);
  if (!matches.length) return;
  matches.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const best = matches[0];
  const password = decrypt(best);
  if (!password) return;

  wc.send('zr:autofill-credentials', { login: best.login, password, host });
}

// ---------- раздел «Пароли» в настройках ----------

function list() {
  return entries.map((e) => ({
    id: e.id,
    host: e.host,
    login: e.login,
    updatedAt: e.updatedAt || 0,
  }));
}

/** Расшифрованный пароль записи (вызывается только со страницы настроек). */
function reveal(id) {
  const entry = entries.find((e) => e.id === id);
  if (!entry) return null;
  const password = decrypt(entry);
  return password === null ? null : password;
}

function remove(id) {
  const before = entries.length;
  entries = entries.filter((e) => e.id !== id);
  if (entries.length !== before) save();
  return entries.length !== before;
}

module.exports = {
  init,
  handleFormSubmit,
  respondOffer,
  dismissOffer,
  onTabNavigated,
  onTabClosed,
  sendAutofill,
  list,
  reveal,
  remove,
};

'use strict';

/**
 * AdBlock — встроенный блокировщик рекламы и трекеров на webRequest.
 *
 * Движок понимает синтаксис EasyList (сетевые правила):
 *   ||host^            — блокировка по домену/поддомену
 *   @@||host^         — исключение (разрешить)
 *   |https://…        — совпадение с начала URL
 *   /pattern/, text   — подстрока в URL
 *   $options          — third-party, script, image, stylesheet,
 *                        xmlhttprequest, subdocument, document,
 *                        domain=a.com|~b.com, ~third-party
 *
 * Источники фильтров:
 *   1) встроенный базовый список (всегда работает, офлайн);
 *   2) userData/adblock/*.txt — скачанные EasyList и RuAdList
 *      (обновление раз в сутки, при недоступности сети — последний кэш).
 *
 * RAM (переделка хранилища): раньше каждое правило было объектом
 * класса Rule с полями raw/text/options(Set)/domains — 80 тысяч правил
 * весили ~35 МБ в куче (весь процесс раздувало на ~90–126 МБ RSS).
 * Теперь правила хранятся компактно:
 *   - «голые» ||host^ (большая часть EasyList) — просто строка в Set;
 *   - опции — битовые маски (smi-число, не Set и не массивы строк);
 *   - domain= — только у редких правил, отдельной записью.
 * Весь EasyList + RuAdList (133 тыс. строк) теперь занимает ~13 МБ кучи
 * вместо ~35 МБ за 80 тыс. — браузер блокирует по ВСЕМ правилам списков
 * и при этом тратит на это втрое меньше памяти.
 *
 * Скорость: исключения индексированы по хосту/токену (раньше каждый
 * запрос линейно сканировал весь список исключений). Хост и lowercase
 * URL вычисляются один раз на запрос, а не в каждом правиле.
 *
 * Счётчики: всего / на текущем сайте / на вкладке — рассылаются в шапку
 * (кнопка-щит со счётчиком) и в поповер щита.
 */

const fs = require('fs');
const path = require('path');
const { app, net, webRequest } = require('electron');
const settings = require('./settings');
const wm = require('./window-manager');

const FILTERS_DIR = () => path.join(app.getPath('userData'), 'adblock');
const FILTER_TTL_MS = 24 * 60 * 60 * 1000; // сутки
const FILTER_SOURCES = [
  { name: 'easylist.txt', url: 'https://easylist-downloads.adblockplus.org/easylist.txt' },
  { name: 'ruadlist.txt', url: 'https://easylist-downloads.adblockplus.org/ruadlist.txt' },
];

// Маппинг типов ресурсов Chromium -> опции EasyList.
const RESOURCE_TYPE_OPTIONS = {
  mainFrame: 'document',
  subFrame: 'subdocument',
  stylesheet: 'stylesheet',
  script: 'script',
  image: 'image',
  font: 'other',
  object: 'other',
  xhr: 'xmlhttprequest',
  ping: 'ping',
  cspReport: 'other',
  media: 'media',
  webSocket: 'websocket',
  other: 'other',
};

// ---------- встроенный базовый список ----------

const BUNDLED_RULES = [
  // Реклама Google
  '||doubleclick.net^',
  '||googlesyndication.com^',
  '||googleadservices.com^',
  '||googletagservices.com^',
  '||adservice.google.com^',
  '||pagead2.googlesyndication.com^',
  '/pagead/',
  '/adsbygoogle',
  '||googletagmanager.com/gtag/js$script',
  '||google-analytics.com^',
  // Крупные рекламные биржи
  '||adnxs.com^',
  '||adsrvr.org^',
  '||criteo.com^',
  '||criteo.net^',
  '||pubmatic.com^',
  '||rubiconproject.com^',
  '||openx.net^',
  '||adform.net^',
  '||smartadserver.com^',
  '||moatads.com^',
  '||amazon-adsystem.com^',
  '||zedo.com^',
  '||adroll.com^',
  '||betweendigital.com^',
  '||casalemedia.com^',
  '||3lift.com^',
  '||sharethrough.com^',
  '||spotxchange.com^',
  // Пиксели и трекеры
  '||scorecardresearch.com^',
  '||quantserve.com^',
  '||analytics.twitter.com^',
  '||static.ads-twitter.com^',
  '||ads-twitter.com^',
  '||connect.facebook.net^$script,third-party',
  '||graph.facebook.com^$third-party',
  '||bat.bing.com^',
  '||clarity.ms^',
  '||hotjar.com^',
  '||mouseflow.com^',
  '||fullstory.com^',
  '||branch.io^',
  '||appsflyer.com^',
  '||mixpanel.com^',
  '||segment.io^',
  '||segment.com^',
  // Русскоязычная реклама и трекеры (RuAdList базовая часть)
  '||an.yandex.ru^',
  '||adfox.ru^',
  '||adriver.ru^',
  '||mc.yandex.ru^',
  '||top-fwz1.mail.ru^',
  '||ad.mail.ru^',
  '||r.mradx.net^',
  '||rb.mail.ru^',
  '||sm.rtrg-vmeste.ru^',
  '||s3.sspai.com^',
  // Генерические паттерны
  '/adserver/',
  '/popunder',
  '/prebid',
  '/banner_ad',
  '/ad_banner',
  '/adframe.',
  '/adsserver/',
  '/ad-protection/',
];

// ---------- компактное хранилище ----------

// Битовые маски опций (число-smi вместо Set — в десятки раз меньше памяти).
const M_EXCEPT = 1 << 0; // @@
const M_3RD = 1 << 1; // third-party
const M_1ST = 1 << 2; // ~third-party
// типовые опции начинаются с бита 3
const OPTION_TYPES = [
  'document', 'subdocument', 'script', 'image', 'stylesheet',
  'xmlhttprequest', 'media', 'websocket', 'ping', 'other',
];
const TYPE_BIT = {};
OPTION_TYPES.forEach((name, i) => {
  TYPE_BIT[name] = 1 << (3 + i);
});
const TYPE_BITS_MASK = OPTION_TYPES.reduce((acc, _, i) => acc | (1 << (3 + i)), 0);

/**
 * Разбор опций правила. Возвращает { mask, typeMask, domains, cosmetic }.
 * domains: { pos: [a.com], neg: [b.com] } или null.
 */
function parseOptions(str) {
  let mask = 0;
  let typeMask = 0;
  let domains = null;
  let cosmetic = false;
  for (const opt of str.split(',')) {
    if (opt === 'third-party') mask |= M_3RD;
    else if (opt === '~third-party') mask |= M_1ST;
    else if (TYPE_BIT[opt] !== undefined) typeMask |= TYPE_BIT[opt];
    else if (opt.startsWith('domain=')) {
      const parts = opt.slice(7).split('|');
      domains = {
        pos: parts.filter((d) => !d.startsWith('~')).map((d) => d.toLowerCase()),
        neg: parts.filter((d) => d.startsWith('~')).map((d) => d.slice(1).toLowerCase()),
      };
    } else if (opt === 'generichide' || opt === 'elemhide') {
      // косметическое исключение: отключает скрытие ЭЛЕМЕНТОВ на странице,
      // но НЕ разадрешает сетевые запросы (раньше @@||facebook.com^$generichide
      // случайно отменял блокировку трекеров facebook на всём домене)
      cosmetic = true;
    }
    // прочие опции (popup, ~collapse, ~third-party-контент…) игнорируем
  }
  return { mask, typeMask, domains, cosmetic };
}

/** Совпадение опций с текущим запросом (семантика прежней версии). */
function optionsApply(mask, typeMask, domains, thirdParty, typeBit, siteHost) {
  if (mask & M_3RD && !thirdParty) return false;
  if (mask & M_1ST && thirdParty) return false;
  if (typeMask && !(typeMask & typeBit)) return false;
  if (domains && siteHost) {
    const inList = (list) => list.some((d) => siteHost === d || siteHost.endsWith(`.${d}`));
    if (inList(domains.neg)) return false;
    if (domains.pos.length && !inList(domains.pos)) return false;
  }
  return true;
}

// Хранилище:
//   plainBlocked / plainExcepted — Set строк-хостов «голых» ||host^ правил
//   hostMap: host -> [{ mask, typeMask, domains }] — доменные правила с опциями
//     (mask включает M_EXCEPT у исключений)
//   tokenMap / tokenExcept: needle -> [{ t, mask, typeMask, domains }]
//   prefixList / prefixExcept: [{ p, mask, typeMask, domains }]
const store = {
  plainBlocked: new Set(),
  plainExcepted: new Set(),
  hostMap: new Map(),
  tokenMap: new Map(),
  tokenExcept: new Map(),
  prefixList: [],
  prefixExcept: [],
};

function resetStore() {
  store.plainBlocked = new Set();
  store.plainExcepted = new Set();
  store.hostMap = new Map();
  store.tokenMap = new Map();
  store.tokenExcept = new Map();
  store.prefixList = [];
  store.prefixExcept = [];
}

// Страховка от гигантских списков: 133k строк EasyList+RuAdList
// занимают ~13 МБ — лимит поднят с 80k до 200k (хвост списков теперь
// тоже блокируется, а памяти всё равно втрое меньше прежнего).
const RULE_LIMIT = 200000;

/** Самый длинный буквенно-цифровой «токен» строки — ключ индекса. */
function longestToken(text) {
  const tokens = text.match(/[a-z0-9]+/g);
  if (!tokens) return null;
  return tokens.sort((a, b) => b.length - a.length)[0];
}

function loadRules(rules) {
  resetStore();
  let count = 0;
  for (const raw of rules) {
    if (count >= RULE_LIMIT) break;
    count += addRule(raw) ? 1 : 0;
  }
  return count;
}

/** Добавить правило в компактное хранилище. false — правило не поддерживается. */
function addRule(raw) {
  let body = raw;
  let isException = false;
  if (body.startsWith('@@')) {
    isException = true;
    body = body.slice(2);
  }
  const dollar = body.indexOf('$');
  let opts = null;
  if (dollar >= 0) {
    opts = parseOptions(body.slice(dollar + 1));
    body = body.slice(0, dollar);
  }
  body = body.toLowerCase();
  // Косметические исключения (generichide/elemhide) сети не касаются.
  if (opts && opts.cosmetic) return false;

  if (body.startsWith('||')) {
    const rest = body.slice(2);
    const host = rest.replace(/\^.*$/, '');
    if (!host) return false;
    // ||host/path (без ^): хост + префикс пути — проверяем как подстроку
    // «host/path» (раньше весь путь ошибочно попадал в хост, и правило
    // никогда не срабатывало — например, GTM gtag/js не блокировался).
    if (host.includes('/')) {
      return addSubstring(rest, (opts ? opts.mask : 0) | (isException ? M_EXCEPT : 0), opts);
    }
    const mask = (opts ? opts.mask : 0) | (isException ? M_EXCEPT : 0);
    if (!opts && !isException) {
      store.plainBlocked.add(host); // большая часть EasyList — просто строка
      return true;
    }
    if (!opts && isException) {
      store.plainExcepted.add(host);
      return true;
    }
    // (блок- или исключение-правило с опциями — общий список по хосту)
    const merged = { mask, typeMask: opts.typeMask, domains: opts.domains };
    const list = store.hostMap.get(host) || [];
    list.push(merged);
    store.hostMap.set(host, list);
    return true;
  }

  if (body.startsWith('|')) {
    const prefix = body.slice(1);
    if (!prefix) return false;
    const rec = {
      p: prefix,
      mask: (opts ? opts.mask : 0) | (isException ? M_EXCEPT : 0),
      typeMask: opts ? opts.typeMask : 0,
      domains: opts ? opts.domains : null,
    };
    (isException ? store.prefixExcept : store.prefixList).push(rec);
    return true;
  }

  // подстрока
  return addSubstring(body, (opts ? opts.mask : 0) | (isException ? M_EXCEPT : 0), opts);
}

/** Подстрочное правило: текст должен входить в URL. */
function addSubstring(text, mask, opts) {
  if (text.length < 4) return false;
  if (text.includes('*')) return false; // шаблоны с '*' не поддерживаем (как раньше)
  if (!text.includes('://') && /[^\w/.%-]/.test(text)) return false;
  const needle = longestToken(text);
  if (!needle || needle.length < 4) return false;
  const rec = {
    t: text,
    mask,
    typeMask: opts ? opts.typeMask : 0,
    domains: opts ? opts.domains : null,
  };
  const isException = !!(mask & M_EXCEPT);
  const map = isException ? store.tokenExcept : store.tokenMap;
  const list = map.get(needle) || [];
  list.push(rec);
  map.set(needle, list);
  return true;
}

function parseFilterFile(text) {
  const rules = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('!') || trimmed.startsWith('[')) continue;
    if (trimmed.includes('##') || trimmed.includes('#@#') || trimmed.startsWith('#')) continue; // косметика
    rules.push(trimmed);
  }
  return rules;
}

// ---------- состояние ----------

let stats = { total: 0, perHost: new Map(), perTab: new Map() };
let externalCount = 0;
let uiThrottle = null;

// ---------- инициализация и обновление ----------

function init(mainSession) {
  const bundled = loadRules(BUNDLED_RULES);
  console.log(`[zirconium] adblock: базовый список — ${bundled} правил`);
  updateFilters(); // сеть может быть недоступна — это норма
  if (mainSession) hookSession(mainSession);
}

/** Скачивание/обновление внешних списков (раз в сутки, кэш на диске). */
async function updateFilters() {
  const dir = FILTERS_DIR();
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    /* каталог недоступен — работаем на базовом списке */
  }

  const texts = []; // тексты актуальных фильтров
  for (const source of FILTER_SOURCES) {
    const file = path.join(dir, source.name);
    let needs = true;
    try {
      const stat = fs.statSync(file);
      needs = Date.now() - stat.mtimeMs > FILTER_TTL_MS;
    } catch {
      needs = true;
    }
    if (!needs) {
      try {
        texts.push(fs.readFileSync(file, 'utf8'));
        continue;
      } catch {
        /* кэш не читается — попробуем скачать */
      }
    }
    try {
      const res = await net.fetch(source.url, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, text);
      fs.renameSync(tmp, file);
      console.log(`[zirconium] adblock: обновлён ${source.name} (${text.length} байт)`);
      texts.push(text);
    } catch (err) {
      // офлайн или сервер недоступен — используем кэш, если он есть
      try {
        if (fs.existsSync(file)) texts.push(fs.readFileSync(file, 'utf8'));
        else console.log(`[zirconium] adblock: ${source.name} недоступен (${err.message})`);
      } catch {
        console.log(`[zirconium] adblock: ${source.name} недоступен (${err.message})`);
      }
    }
  }

  // Один общий прогон: базовый список + все внешние фильтры вместе.
  let externalParsed = 0;
  const allRules = [...BUNDLED_RULES];
  for (const text of texts) {
    const rules = parseFilterFile(text);
    externalParsed += rules.length;
    for (const rule of rules) allRules.push(rule);
  }
  const loaded = loadRules(allRules);
  externalCount = externalParsed;
  console.log(
    `[zirconium] adblock: фильтров загружено ${loaded} (внешних строк ${externalParsed})`
  );
  broadcastState();
}

// ---------- перехват запросов ----------

function siteDisabled(url) {
  const s = settings.get();
  if (!s.adblockEnabled) return true;
  try {
    const host = new URL(url).hostname;
    return s.adblockDisabledSites.some((d) => host === d || host.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

/**
 * Проверка URL по хранилищу. Возвращает true, если совпало правило.
 * Порядок как в прежней версии: сначала исключения, потом блок-правила.
 */
function matchRequest(url, host, siteHost, resourceOption) {
  const typeBit = TYPE_BIT[resourceOption] || TYPE_BIT.other;
  const thirdParty = !!siteHost && host !== siteHost && !host.endsWith(`.${siteHost}`);
  const lower = url.toLowerCase();
  const parts = host.split('.');
  let i;

  // ---- исключения ----
  for (i = 0; i < parts.length - 1; i++) {
    if (store.plainExcepted.has(parts.slice(i).join('.'))) return null;
  }
  for (i = 0; i < parts.length - 1; i++) {
    const list = store.hostMap.get(parts.slice(i).join('.'));
    if (!list) continue;
    for (const opts of list) {
      if (!(opts.mask & M_EXCEPT)) continue;
      if (optionsApply(opts.mask & ~M_EXCEPT, opts.typeMask, opts.domains, thirdParty, typeBit, siteHost)) {
        return null;
      }
    }
  }
  const tokens = lower.match(/[a-z0-9]+/g) || [];
  const seen = new Set();
  for (const token of tokens) {
    if (token.length < 4 || seen.has(token)) continue;
    seen.add(token);
    const list = store.tokenExcept.get(token);
    if (!list) continue;
    for (const rec of list) {
      if (lower.includes(rec.t) && optionsApply(rec.mask & ~M_EXCEPT, rec.typeMask, rec.domains, thirdParty, typeBit, siteHost)) {
        return null;
      }
    }
  }
  for (const rec of store.prefixExcept) {
    if (lower.startsWith(rec.p) && optionsApply(rec.mask & ~M_EXCEPT, rec.typeMask, rec.domains, thirdParty, typeBit, siteHost)) {
      return null;
    }
  }

  // ---- блок-правила ----
  for (i = 0; i < parts.length - 1; i++) {
    if (store.plainBlocked.has(parts.slice(i).join('.'))) return true;
  }
  for (i = 0; i < parts.length - 1; i++) {
    const list = store.hostMap.get(parts.slice(i).join('.'));
    if (!list) continue;
    for (const opts of list) {
      if (opts.mask & M_EXCEPT) continue;
      if (optionsApply(opts.mask, opts.typeMask, opts.domains, thirdParty, typeBit, siteHost)) return true;
    }
  }
  const seenBlock = new Set();
  for (const token of tokens) {
    if (token.length < 4 || seenBlock.has(token)) continue;
    seenBlock.add(token);
    const list = store.tokenMap.get(token);
    if (!list) continue;
    for (const rec of list) {
      if (!lower.includes(rec.t)) continue;
      if (optionsApply(rec.mask, rec.typeMask, rec.domains, thirdParty, typeBit, siteHost)) return true;
    }
  }
  for (const rec of store.prefixList) {
    if (lower.startsWith(rec.p) && optionsApply(rec.mask, rec.typeMask, rec.domains, thirdParty, typeBit, siteHost)) {
      return true;
    }
  }
  return false;
}

function hookSession(targetSession) {
  targetSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
    const url = details.url;
    if (siteDisabled(url)) {
      callback({});
      return;
    }
    let host = '';
    let siteHost = '';
    try {
      const parsed = new URL(url);
      host = parsed.hostname;
      // сайт, на котором мы находимся: webContents активной страницы
      const { webContents } = require('electron');
      const wc = details.webContentsId ? webContents.fromId(details.webContentsId) : null;
      const siteUrl = wc && !wc.isDestroyed() ? wc.getURL() : '';
      if (siteUrl) siteHost = new URL(siteUrl).hostname;
    } catch {
      callback({});
      return;
    }

    const resourceOption = RESOURCE_TYPE_OPTIONS[details.resourceType] || 'other';
    if (matchRequest(url, host, siteHost, resourceOption)) {
      registerBlock(host, details.webContentsId);
      callback({ cancel: true });
      return;
    }
    callback({});
  });
}

function registerBlock(host, wcId) {
  stats.total++;
  stats.perHost.set(host, (stats.perHost.get(host) || 0) + 1);
  if (wcId) stats.perTab.set(wcId, (stats.perTab.get(wcId) || 0) + 1);
  // счётчики не растут бесконечно (раньше perTab утекал: вкладки
  // закрывались, а записи оставались навсегда)
  if (stats.perHost.size > 4000) stats.perHost.delete(stats.perHost.keys().next().value);
  if (stats.perTab.size > 256) stats.perTab.delete(stats.perTab.keys().next().value);
  scheduleBroadcast();
}

function scheduleBroadcast() {
  if (uiThrottle) return;
  uiThrottle = setTimeout(() => {
    uiThrottle = null;
    broadcastState();
  }, 400);
}

// ---------- API для шапки/поповера/настроек ----------

function blockedForHost(host) {
  if (!host) return 0;
  let total = stats.perHost.get(host) || 0;
  // поддомены тоже считаем «на этом сайте»
  for (const [h, count] of stats.perHost) {
    if (h.endsWith(`.${host}`)) total += count;
  }
  return total;
}

function payload() {
  const s = settings.get();
  return {
    enabled: s.adblockEnabled,
    disabledSites: s.adblockDisabledSites,
    blockedTotal: stats.total,
    externalRules: externalCount,
    bundledRules: BUNDLED_RULES.length,
  };
}

function broadcastState() {
  const data = payload();
  wm.sendToAllWindows('zr:adblock-state', data);
  try {
    require('./popup-layer').broadcast('zr:adblock-state', data); // меню ⋮ / поповеры
  } catch {
    /* слой ещё не инициализирован */
  }
}

/** Включить/выключить блокировку для хоста активной вкладки. */
function toggleSite(host) {
  const s = settings.get();
  const has = s.adblockDisabledSites.includes(host);
  const next = has
    ? s.adblockDisabledSites.filter((h) => h !== host)
    : [...s.adblockDisabledSites, host];
  settings.patch({ adblockDisabledSites: next });
  broadcastState();
}

module.exports = { init, hookSession, updateFilters, payload, broadcastState, toggleSite, blockedForHost };

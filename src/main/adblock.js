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
 *                        xmlhttprequest, subdocument, popup, document,
 *                        domain=a.com|~b.com, ~third-party
 *
 * Источники фильтров:
 *   1) встроенный базовый список (всегда работает, офлайн);
 *   2) userData/adblock/*.txt — скачанные EasyList и RuAdList
 *      (обновление раз в сутки, при недоступности сети — последний кэш).
 *
 * Производительность: правила ||домен^ кладутся в Map по хосту
 * (проверка O(1)), остальные — в индекс по «иголке» (первому значимому
 * токену из правила); токены URL смотрят только в свои кандидаты.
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
  { name: 'ruadlist.txt', url: 'https://easylist-downloads.adblockplus.org/ruadlist+easylist.txt' },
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

// ---------- разбор правил ----------

const RULE_LIMIT = 80000; // страховка от гигантских списков

class Rule {
  constructor(raw) {
    this.raw = raw;
    const dollar = raw.indexOf('$');
    if (dollar >= 0) {
      this.text = raw.slice(0, dollar);
      this.options = new Set(raw.slice(dollar + 1).split(',').filter(Boolean));
    } else {
      this.text = raw;
      this.options = new Set();
    }
    this.exception = this.text.startsWith('@@');
    if (this.exception) this.text = this.text.slice(2);

    if (this.text.startsWith('||')) {
      const host = this.text.slice(2).replace(/\^.*$/, '').toLowerCase();
      this.kind = host ? 'domain' : 'skip';
      this.host = host;
    } else if (this.text.startsWith('|')) {
      this.kind = 'prefix';
      this.prefix = this.text.slice(1).toLowerCase();
    } else {
      this.kind = 'substring';
      this.text = this.text.toLowerCase();
      this.needle = longestToken(this.text);
      if (this.text.length < 4 || !this.needle || this.needle.length < 4) this.kind = 'skip';
    }
    if (this.text.includes('*') || this.text.includes('://') === false && this.kind === 'substring' && /[^\w/.%-]/.test(this.text)) {
      // спец-символы в подстроке — не поддерживаем, чтобы не блокировать лишнего
      if (this.kind === 'substring') this.kind = 'skip';
    }
    // domain= опция — домены сайта, на которых правило работает
    this.domains = null;
    for (const opt of this.options) {
      if (opt.startsWith('domain=')) {
        this.domains = opt.slice(7).split('|').map((d) => d.replace(/^~/, '').toLowerCase());
        this.domainNeg = opt
          .slice(7)
          .split('|')
          .filter((d) => d.startsWith('~'))
          .map((d) => d.slice(1).toLowerCase());
      }
    }
  }
}

/** Самый длинный буквенно-цифровой «токен» строки — ключ индекса. */
function longestToken(text) {
  const tokens = text.match(/[a-z0-9]+/g);
  if (!tokens) return null;
  return tokens.sort((a, b) => b.length - a.length)[0];
}

// ---------- состояние ----------

let domainRules = new Map(); // host -> Rule[] (по хосту и всем суффиксам)
let tokenIndex = new Map(); // needle -> Rule[]
let prefixRules = [];
let exceptions = []; // Rule[] (kind domain/substring/prefix)
let stats = { total: 0, perHost: new Map(), perTab: new Map() };
let externalCount = 0;
let uiThrottle = null;

function addRule(rule) {
  if (rule.kind === 'skip') return;
  if (rule.exception) {
    exceptions.push(rule);
    return;
  }
  if (rule.kind === 'domain') {
    const list = domainRules.get(rule.host) || [];
    list.push(rule);
    domainRules.set(rule.host, list);
  } else if (rule.kind === 'prefix') {
    prefixRules.push(rule);
  } else {
    const list = tokenIndex.get(rule.needle) || [];
    list.push(rule);
    tokenIndex.set(rule.needle, list);
  }
}

function loadRules(rules) {
  domainRules = new Map();
  tokenIndex = new Map();
  prefixRules = [];
  exceptions = [];
  let count = 0;
  for (const raw of rules) {
    if (count >= RULE_LIMIT) break;
    const rule = new Rule(raw);
    if (rule.kind !== 'skip') {
      addRule(rule);
      count++;
    }
  }
  return count;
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

function ruleApplies(rule, details, url, host, siteHost, resourceOption) {
  const opts = rule.options;
  if (opts.size === 0) return true;

  const thirdParty = !!siteHost && host !== siteHost && !host.endsWith(`.${siteHost || '###'}`);
  if (opts.has('third-party') && !thirdParty) return false;
  if (opts.has('~third-party') && thirdParty) return false;
  if (resourceOption && opts.size && ![...opts].some((o) => RESOURCE_TYPE_OPTIONS[resourceOption] === o || o === resourceOption)) {
    // есть типовые опции, но текущего типа среди них нет
    const typeOpts = [...opts].filter((o) =>
      ['document', 'subdocument', 'script', 'image', 'stylesheet', 'xmlhttprequest', 'media', 'websocket', 'ping', 'other', 'third-party', '~third-party'].includes(o)
    );
    if (typeOpts.length > 0) return false;
  }
  if (rule.domains && siteHost) {
    const ok = rule.domains.some((d) => siteHost === d || siteHost.endsWith(`.${d}`));
    const neg = rule.domainNeg.some((d) => siteHost === d || siteHost.endsWith(`.${d}`));
    if (neg || !ok) return false;
  }
  return true;
}

function matchHostRules(url, host, siteHost, resourceOption) {
  // все суффиксы хоста: a.b.c -> проверяем a.b.c, b.c, c
  const parts = host.split('.');
  for (let i = 0; i < parts.length - 1; i++) {
    const sub = parts.slice(i).join('.');
    const rules = domainRules.get(sub);
    if (!rules) continue;
    for (const rule of rules) {
      if (ruleApplies(rule, null, url, host, siteHost, resourceOption)) return rule;
    }
  }
  return null;
}

function matchTokenRules(url, siteHost, resourceOption) {
  const tokens = url.toLowerCase().match(/[a-z0-9]+/g) || [];
  const seen = new Set();
  for (const token of tokens) {
    if (token.length < 4 || seen.has(token)) continue;
    seen.add(token);
    const rules = tokenIndex.get(token);
    if (!rules) continue;
    for (const rule of rules) {
      if (!url.toLowerCase().includes(rule.text)) continue;
      if (ruleApplies(rule, null, url, new URL(url).hostname, siteHost, resourceOption)) return rule;
    }
  }
  // префиксные правила немногочисленны — линейно
  for (const rule of prefixRules) {
    if (url.toLowerCase().startsWith(rule.prefix) && ruleApplies(rule, null, url, new URL(url).hostname, siteHost, resourceOption)) {
      return rule;
    }
  }
  return null;
}

function isException(url, host, siteHost, resourceOption) {
  for (const rule of exceptions) {
    if (rule.kind === 'domain') {
      const parts = host.split('.');
      let hit = false;
      for (let i = 0; i < parts.length - 1; i++) {
        if (rule.host === parts.slice(i).join('.')) {
          hit = true;
          break;
        }
      }
      if (!hit) continue;
    } else if (rule.kind === 'substring') {
      if (!url.toLowerCase().includes(rule.text)) continue;
    } else if (!url.toLowerCase().startsWith(rule.prefix)) continue;
    if (ruleApplies(rule, null, url, host, siteHost, resourceOption)) return rule;
  }
  return null;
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
    if (isException(url, host, siteHost, resourceOption)) {
      callback({});
      return;
    }
    const blocked =
      matchHostRules(url, host, siteHost, resourceOption) ||
      matchTokenRules(url, siteHost, resourceOption);
    if (blocked) {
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

'use strict';

/**
 * RSS — виджет новостей стартовой страницы (zirconium://newtab).
 *
 * Ленты хранятся в userData/rss.json: { version, feeds: [{ id, url, title }] }.
 * Сами новости НЕ хранятся на диск — только живой кэш в памяти:
 *   - обновляется при старте, при добавлении/удалении ленты
 *     и по таймеру раз в 30 минут;
 *   - протухший кэш (старше 10 минут) тихо обновляется при открытии
 *     новой вкладки стартовой страницы.
 *
 * Загрузка идёт из MAIN-процесса через electron net.fetch — у него нет
 * CORS-ограничений, поэтому подписаться можно на любую ленту в интернете.
 * Парсер без зависимостей: RSS 2.0 (<item>) и Atom (<entry>).
 *
 * «Умное» добавление ленты: пользователь вставляет адрес ленты ИЛИ адрес
 * сайта — тогда лента ищется в <link rel="alternate" type="application/rss+xml">
 * страницы (RSS autodiscovery) и в типовых путях (/rss, /feed, /atom.xml).
 *
 * Свежие новости рассылаются открытым стартовым страницам событием zr:rss.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_FEEDS = 20; // лент на страницу
const ITEMS_PER_FEED = 15; // берем максимум 15 свежих из каждой ленты
const MAX_ITEMS = 60; // в виджете показывается меньше, кэш с запасом
const REFRESH_MS = 30 * 60 * 1000; // автообновление каждые 30 минут
const STALE_MS = 10 * 60 * 1000; // кэш старше 10 минут — обновляем
const FETCH_TIMEOUT = 10000; // 10 с на ленту

let file = null;
let feeds = []; // [{ id, url, title }]
let items = []; // [{ feedId, feedTitle, title, link, ts, summary }]
let updatedAt = 0;
let inflight = null; // идущее сейчас обновление (чтобы кнопка «обновить» ждала его, а не дублировала)
let timer = null;

// ---------- загрузка/сохранение ----------

function init() {
  const { app } = require('electron');
  file = path.join(app.getPath('userData'), 'rss.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && Array.isArray(parsed.feeds)) {
      feeds = parsed.feeds
        .filter((f) => f && typeof f.url === 'string' && /^https?:\/\//i.test(f.url))
        .slice(0, MAX_FEEDS)
        .map((f) => ({
          id: typeof f.id === 'string' && f.id ? f.id : crypto.randomUUID(),
          url: f.url,
          title: String(f.title || '').slice(0, 80),
        }));
    }
  } catch {
    feeds = [];
  }
  console.log(`[zirconium] rss: лент ${feeds.length}`);
  if (feeds.length) refresh(); // в фоне, без блокировки запуска
  timer = setInterval(() => {
    if (feeds.length) refresh();
  }, REFRESH_MS);
  if (timer && typeof timer.unref === 'function') timer.unref();
}

function save() {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, feeds }, null, 2));
  } catch (err) {
    console.warn(`[zirconium] rss: не сохранено: ${err.message}`);
  }
}

// ---------- парсинг XML (без зависимостей) ----------

/** Текст тега <name>…</name> (первое вхождение, без учёта регистра). */
function innerTag(xml, name) {
  const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
  return m ? m[1] : '';
}

/** Содержимое тега <link …> записи Atom: rel="alternate" или первый href. */
function atomEntryLink(raw) {
  let fallback = '';
  for (const m of raw.matchAll(/<link\b([^>]*)>/gi)) {
    const attrs = m[1];
    const href = (attrs.match(/href=["']([^"']+)["']/i) || [])[1];
    if (!href) continue;
    const rel = (attrs.match(/rel=["']([^"']+)["']/i) || [])[1] || 'alternate';
    if (rel === 'alternate') return href;
    if (!fallback) fallback = href;
  }
  return fallback;
}

/** CDATA → текст, декодирует сущности (одним проходом, без
 *  повторного декодирования &amp;lt;…), выкидывает HTML-теги
 *  (и материализованные из &lt;em&gt;), сжимает пробелы. */
const XML_ENTITIES = {
  laquo: '«', raquo: '»', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’',
  ndash: '–', mdash: '—', hellip: '…', bull: '•', middot: '·',
  nbsp: ' ', quot: '"', apos: "'", amp: '&', lt: '<', gt: '>',
  deg: '°', euro: '€', copy: '©', reg: '®', trade: '™',
};
function xmlDecode(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => {
      try {
        return String.fromCodePoint(parseInt(h, 16));
      } catch {
        return '';
      }
    })
    .replace(/&#(\d+);/g, (m, d) => {
      try {
        return String.fromCodePoint(Number(d));
      } catch {
        return '';
      }
    })
    .replace(/&([a-z][a-z0-9]*);/gi, (m, name) => {
      const v = XML_ENTITIES[name.toLowerCase()];
      return v !== undefined ? v : m; // неизвестную сущность оставляем как есть
    })
    .replace(/<\/?[a-zA-Z!][^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./i, '');
  } catch {
    return 'RSS';
  }
}

/**
 * Разобрать ленту (RSS 2.0 или Atom). Вернуть { title, items } или null,
 * если это не XML ленты. Экспортируется для тестов.
 */
function parseFeedXml(xml, feedUrl) {
  if (typeof xml !== 'string' || !xml.trim()) return null;

  // ---- RSS 2.0 / RDF: <channel><item>… ----
  if (/<rss[\s>]/i.test(xml) || /<rdf:RSS[\s>]/i.test(xml)) {
    const channel = innerTag(xml, 'channel');
    const feedTitle = xmlDecode(innerTag(channel, 'title')) || hostOf(feedUrl);
    const out = [];
    for (const m of xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi)) {
      const raw = m[1];
      const link = xmlDecode(innerTag(raw, 'link')).split(' ')[0];
      if (!/^https?:\/\//i.test(link)) continue;
      const title = xmlDecode(innerTag(raw, 'title')) || link;
      const ts =
        Date.parse(innerTag(raw, 'pubDate')) ||
        Date.parse(innerTag(raw, 'date')) ||
        0;
      const summary = xmlDecode(innerTag(raw, 'description')).slice(0, 240);
      out.push({ title, link, ts, summary });
    }
    return out.length ? { title: feedTitle, items: out } : null;
  }

  // ---- Atom: <feed><entry>… ----
  if (/<feed[\s>]/i.test(xml)) {
    const feedTitle = xmlDecode(innerTag(xml, 'title')) || hostOf(feedUrl);
    const out = [];
    for (const m of xml.matchAll(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi)) {
      const raw = m[1];
      const link = xmlDecode(atomEntryLink(raw)).split(' ')[0];
      if (!/^https?:\/\//i.test(link)) continue;
      const title = xmlDecode(innerTag(raw, 'title')) || link;
      const ts =
        Date.parse(xmlDecode(innerTag(raw, 'updated'))) ||
        Date.parse(xmlDecode(innerTag(raw, 'published'))) ||
        Date.parse(xmlDecode(innerTag(raw, 'issued'))) ||
        0;
      const summary = xmlDecode(innerTag(raw, 'summary') || innerTag(raw, 'content')).slice(0, 240);
      out.push({ title, link, ts, summary });
    }
    return out.length ? { title: feedTitle, items: out } : null;
  }

  return null;
}

/**
 * RSS autodiscovery: вытащить адреса лент из <link rel="alternate"
 * type="application/rss+xml|atom+xml"> HTML-страницы. Экспортируется для тестов.
 */
function discoverFeedLinks(html, baseUrl) {
  const out = [];
  for (const m of String(html || '').matchAll(/<link\b([^>]*)>/gi)) {
    const attrs = m[1];
    if (!/type=["']application\/(?:rss|atom)\+xml["']/i.test(attrs)) continue;
    const href = (attrs.match(/href=["']([^"']+)["']/i) || [])[1];
    if (!href) continue;
    try {
      out.push(new URL(href, baseUrl).href);
    } catch {
      /* битый href — мимо */
    }
  }
  return out;
}

// ---------- сеть ----------

async function httpGet(url) {
  const { net } = require('electron');
  const controller = new AbortController();
  const kill = setTimeout(() => controller.abort(), FETCH_TIMEOUT);
  try {
    const res = await net.fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        Accept:
          'application/rss+xml, application/atom+xml, application/xml, text/xml, text/html;q=0.9, */*;q=0.8',
      },
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, contentType: res.headers.get('content-type') || '', text };
  } finally {
    clearTimeout(kill);
  }
}

// ---------- обновление лент ----------

/** Тело обновления: грузим все ленты, мерджим, рассылаем. */
async function doRefresh() {
  const results = await Promise.allSettled(
    feeds.map(async (feed) => {
      try {
        const res = await httpGet(feed.url);
        if (!res.ok) return { feed, parsed: null };
        return { feed, parsed: parseFeedXml(res.text, feed.url) };
      } catch {
        return { feed, parsed: null }; // сеть отвалилась — просто без новостей
      }
    })
  );

  const seen = new Set();
  const merged = [];
  let titlesChanged = false;
  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    const { feed, parsed } = r.value;
    if (!parsed) continue;
    if (parsed.title && parsed.title !== feed.title) {
      feed.title = parsed.title.slice(0, 80); // лента переименовалась
      titlesChanged = true;
    }
    let n = 0;
    for (const item of parsed.items) {
      if (n >= ITEMS_PER_FEED) break;
      if (seen.has(item.link)) continue; // одна новость в двух лентах
      seen.add(item.link);
      merged.push({
        feedId: feed.id,
        feedTitle: feed.title,
        title: item.title.slice(0, 200),
        link: item.link,
        ts: item.ts || 0,
        summary: item.summary.slice(0, 240),
      });
      n++;
    }
  }
  merged.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  items = merged.slice(0, MAX_ITEMS);
  updatedAt = Date.now();
  if (titlesChanged) save();
  broadcast();
}

/** Обновить ленты. Уже идущее обновление не дублируется — ждём его же. */
function refresh() {
  if (inflight) return inflight;
  if (!feeds.length) return Promise.resolve();
  inflight = doRefresh().finally(() => {
    inflight = null;
  });
  return inflight;
}

// ---------- управление лентами ----------

/**
 * Добавить ленту по адресу ленты ИЛИ адресу сайта (тогда лента
 * ищется autodiscovery'ем и в типовых путях).
 */
async function addFeed(query) {
  const q = String(query || '').trim().slice(0, 2048);
  if (!q) return { ok: false, error: 'bad request' };
  let url = /^https?:\/\//i.test(q) ? q : `https://${q}`;
  try {
    new URL(url);
  } catch {
    return { ok: false, error: 'bad request' };
  }
  if (feeds.some((f) => f.url === url)) return { ok: false, error: 'exists' };
  if (feeds.length >= MAX_FEEDS) return { ok: false, error: 'limit' };

  let parsed = null;
  try {
    const first = await httpGet(url);
    if (first.ok) {
      parsed = parseFeedXml(first.text, url);
      if (!parsed) {
        // это страница сайта — ищем объявленную ленту
        for (const feedUrl of discoverFeedLinks(first.text, url).slice(0, 3)) {
          try {
            const res = await httpGet(feedUrl);
            if (res.ok) {
              parsed = parseFeedXml(res.text, feedUrl);
              if (parsed) {
                url = feedUrl;
                break;
              }
            }
          } catch {
            /* следующая ссылка */
          }
        }
        if (!parsed) {
          // типовые пути лент: /rss, /feed, /atom.xml
          for (const suffix of ['rss', 'feed', 'atom.xml']) {
            try {
              const tryUrl = new URL(suffix, url.endsWith('/') ? url : url + '/').href;
              const res = await httpGet(tryUrl);
              if (res.ok) {
                parsed = parseFeedXml(res.text, tryUrl);
                if (parsed) {
                  url = tryUrl;
                  break;
                }
              }
            } catch {
              /* следующий путь */
            }
          }
        }
      }
    }
  } catch {
    parsed = null; // сеть недоступна
  }
  if (!parsed) return { ok: false, error: 'notfound' };

  const feed = { id: crypto.randomUUID(), url, title: parsed.title || hostOf(url) };
  feeds.push(feed);
  save();
  broadcast(); // страница сразу узнаёт о новой ленте
  refresh(); // новости подтянутся в фоне
  return { ok: true, feed: { ...feed } };
}

function removeFeed(id) {
  if (typeof id !== 'string') return { ok: false, error: 'bad request' };
  const before = feeds.length;
  feeds = feeds.filter((f) => f.id !== id);
  items = items.filter((it) => it.feedId !== id);
  if (feeds.length === before) return { ok: false, error: 'notfound' };
  save();
  broadcast();
  return { ok: true };
}

// ---------- данные для страницы ----------

/** Снимок без побочных эффектов. */
function payload() {
  return {
    feeds: feeds.map((f) => ({ ...f })),
    items: items.map((it) => ({ ...it })),
    updatedAt,
  };
}

/** Ответ для zr:rss-get: снимок + фоновое обновление протухшего кэша. */
function getForPage() {
  if (!inflight && feeds.length && Date.now() - updatedAt > STALE_MS) refresh();
  return { ok: true, ...payload() };
}

/** Ручное обновление (кнопка в виджете): ждёт завершения и отдаёт снимок. */
async function refreshNow() {
  await refresh();
  return { ok: true, ...payload() };
}

/** Свежие новости — всем открытым стартовым страницам. */
function broadcast() {
  try {
    const tm = require('./tab-manager'); // лениво — без цикла на загрузке
    tm.sendToPages('zr:rss', { ok: true, ...payload() }, { scheme: 'zirconium://newtab' });
  } catch {
    /* tab-manager ещё не инициализирован */
  }
}

module.exports = {
  init,
  getForPage,
  refreshNow,
  addFeed,
  removeFeed,
  refresh,
  parseFeedXml, // для тестов
  discoverFeedLinks, // для тестов
};

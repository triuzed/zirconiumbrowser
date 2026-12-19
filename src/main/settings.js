'use strict';

/**
 * Settings — настройки браузера с сохранением в JSON (userData/settings.json).
 * Одна копия на всё приложение (окна Инкогнито читают те же настройки).
 *
 * Группы настроек:
 *   - поиск и домашняя страница, панель закладок;
 *   - язык интерфейса ('auto' | код из 10 поддерживаемых);
 *   - внешний вид: тема, акцент, скругление, стеклянный блик,
 *     масштаб интерфейса, анимации, шрифт;
 *   - стартовая страница: фон, часы, быстрые ссылки, виджеты;
 *   - конструктор панели: видимость кнопок шапки;
 *   - производительность: усыпление неактивных вкладок (минуты, 0 = никогда);
 *   - AdBlock: включён + список сайтов-исключений;
 *   - загрузки: папка, «всегда спрашивать», авто-поповер.
 *
 * payload() для renderer'ов включает пакет локализации — смена языка
 * применяется мгновенно во всех окнах и страницах.
 */

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { app, nativeTheme } = require('electron');
const wm = require('./window-manager');
const i18n = require('./i18n');

// Рассылка на страницы вкладок делает подписчик (tab-manager) — так мы
// избегаем цикла зависимостей settings <-> tab-manager.
const emitter = new EventEmitter();

const SEARCH_ENGINES = {
  google: { name: 'Google', template: 'https://www.google.com/search?q=%s' },
  yandex: { name: 'Яндекс', template: 'https://yandex.ru/search/?text=%s' },
  duckduckgo: { name: 'DuckDuckGo', template: 'https://duckduckgo.com/?q=%s' },
  bing: { name: 'Bing', template: 'https://www.bing.com/search?q=%s' },
};

const THEMES = ['graphite', 'oled', 'purple', 'blue'];
const BACKGROUNDS = ['none', 'warm', 'ocean', 'forest', 'aurora', 'image'];
// Стиль оформления: MD3 Expressive (по умолчанию) или классический браузер.
const UI_STYLES = ['md3', 'classic'];
// Режим темы: тёмная / светлая / как в системе (nativeTheme).
const THEME_MODES = ['dark', 'light', 'system'];
// Палитры Material You (стальной синий — под логотип Zr, графит — монохром).
const MD_PALETTES = ['steel', 'graphite', 'emerald', 'purple', 'amber'];
// Шрифты интерфейса (семейство, применяемое ко всем внутренним страницам).
const UI_FONTS = ['default', 'system', 'arial', 'verdana', 'georgia', 'times', 'mono'];
// Кнопки шапки, которыми управляет конструктор панели.
const HEADER_BUTTONS = ['downloads', 'incognito', 'extensions', 'pip'];
// Виджеты стартовой страницы.
const WIDGETS = ['weather', 'notes', 'topsites', 'tasks', 'rss'];

const DEFAULTS = {
  searchEngine: 'google', // google | yandex | duckduckgo | bing | custom
  customSearchUrl: '',    // свой шаблон вида https://example.com/search?q=%s
  homePage: 'zirconium',  // zirconium | custom
  customHomeUrl: '',
  showBookmarksBar: true,

  // --- язык ---
  language: 'auto', // auto | ru | en | zh | es | de | fr | pt | ja | ko | uk

  // --- внешний вид ---
  uiStyle: 'md3',        // md3 (Material Design 3 Expressive) | classic (обычный браузер)
  themeMode: 'dark',     // dark | light | system (nativeTheme)
  mdPalette: 'steel',    // steel | graphite | emerald | purple | amber | custom
  mdShapes: true,        // анимированные фигуры Material 3 Expressive
  theme: 'graphite',     // graphite | oled | purple | blue (legacy-палитры)
  accent: '#a8c7fa', // акцентный цвет (hex)
  radius: 16,        // скругление карточек, px (0..24; 0 = строгие прямые углы)
  glass: 0.06,       // интенсивность стеклянного блика шапки (0..0.25)
  uiScale: 1,         // масштаб служебных страниц (0.85..1.15)
  uiAnimations: true, // анимации интерфейса (переходы, фигуры)
  uiFont: 'default',  // шрифт интерфейса (default | system | arial | …)

  // --- стартовая страница ---
  newtabBackground: 'none', // none | warm | ocean | forest | aurora | image
  newtabBackgroundImage: '', // URL или путь (для image)
  newtabShowClock: true,
  newtabShowLinks: true,
  newtabWidgets: {
    weather: true, // погода (open-meteo, город настраивается на странице)
    notes: true,   // быстрые заметки
    topsites: true, // топ сайтов из истории
    tasks: true,   // список задач
    rss: true,     // новости RSS (ленты настраиваются на странице)
  },

  // --- конструктор панели (видимость кнопок шапки) ---
  headerButtons: {
    downloads: true,
    incognito: true,
    extensions: true,
    pip: true,
  },

  // --- производительность ---
  tabSleepMinutes: 15, // усыплять неактивные вкладки; 0 = никогда

  // --- AdBlock ---
  adblockEnabled: true,
  adblockDisabledSites: [], // хосты, где блокировка выключена

  // --- загрузки ---
  downloadsDir: '',       // '' = системная папка «Загрузки»
  downloadsAlwaysAsk: false,
  downloadsAutoPopover: true,
};

let current = structuredClone(DEFAULTS);
let file = null;

const isHttpUrl = (s) => typeof s === 'string' && /^https?:\/\//i.test(s) && !/\s/.test(s);
const isTemplate = (s) => isHttpUrl(s) && s.includes('%s');
const isHexColor = (s) => typeof s === 'string' && /^#[0-9a-fA-F]{6}$/.test(s);
const isHost = (s) => typeof s === 'string' && /^[a-z0-9.-]+$/i.test(s) && s.length <= 253;

function init() {
  file = path.join(app.getPath('userData'), 'settings.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    patch(parsed, { silent: true });
  } catch {
    current = structuredClone(DEFAULTS);
  }
  applyThemeSource(); // nativeTheme следует выбранному режиму
  console.log(`[zirconium] настройки: ${file}`);
}

/** Режим темы для nativeTheme (влияет и на системные элементы Chromium). */
function applyThemeSource() {
  const mode = current.themeMode || 'dark';
  try {
    nativeTheme.themeSource = mode; // 'dark' | 'light' | 'system'
  } catch {
    /* nativeTheme не критичен */
  }
}

/** Фактическая тема с учётом «Как в системе»: 'dark' | 'light'. */
function effectiveTheme() {
  if ((current.themeMode || 'dark') !== 'system') return current.themeMode;
  try {
    return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
  } catch {
    return 'dark';
  }
}

function patch(next, { silent = false } = {}) {
  if (!next || typeof next !== 'object') return;
  const merged = structuredClone(current);
  const s = next.settings && typeof next.settings === 'object' ? next.settings : next;

  if (
    typeof s.searchEngine === 'string' &&
    (SEARCH_ENGINES[s.searchEngine] || s.searchEngine === 'custom')
  ) {
    merged.searchEngine = s.searchEngine;
  }
  if (typeof s.customSearchUrl === 'string') merged.customSearchUrl = s.customSearchUrl.trim();
  if (s.homePage === 'zirconium' || s.homePage === 'custom') merged.homePage = s.homePage;
  if (typeof s.customHomeUrl === 'string') merged.customHomeUrl = s.customHomeUrl.trim();
  if (typeof s.showBookmarksBar === 'boolean') merged.showBookmarksBar = s.showBookmarksBar;

  // язык
  if (s.language === 'auto' || i18n.normalizeLocale(s.language)) merged.language = s.language;

  // внешний вид
  if (UI_STYLES.includes(s.uiStyle)) merged.uiStyle = s.uiStyle;
  if (THEME_MODES.includes(s.themeMode)) merged.themeMode = s.themeMode;
  if (MD_PALETTES.includes(s.mdPalette) || s.mdPalette === 'custom') {
    merged.mdPalette = s.mdPalette;
  }
  if (typeof s.mdShapes === 'boolean') merged.mdShapes = s.mdShapes;
  if (typeof s.uiAnimations === 'boolean') merged.uiAnimations = s.uiAnimations;
  if (UI_FONTS.includes(s.uiFont)) merged.uiFont = s.uiFont;
  if (THEMES.includes(s.theme)) merged.theme = s.theme;
  if (isHexColor(s.accent)) merged.accent = s.accent.toLowerCase();
  if (Number.isFinite(Number(s.radius))) {
    merged.radius = Math.min(24, Math.max(0, Math.round(Number(s.radius))));
  }
  if (Number.isFinite(Number(s.glass))) {
    merged.glass = Math.min(0.25, Math.max(0, Number(s.glass)));
  }
  if (Number.isFinite(Number(s.uiScale))) {
    merged.uiScale = Math.min(1.15, Math.max(0.85, Math.round(Number(s.uiScale) * 100) / 100));
  }

  // стартовая страница
  if (BACKGROUNDS.includes(s.newtabBackground)) merged.newtabBackground = s.newtabBackground;
  if (typeof s.newtabBackgroundImage === 'string') {
    merged.newtabBackgroundImage = s.newtabBackgroundImage.trim().slice(0, 2048);
  }
  if (typeof s.newtabShowClock === 'boolean') merged.newtabShowClock = s.newtabShowClock;
  if (typeof s.newtabShowLinks === 'boolean') merged.newtabShowLinks = s.newtabShowLinks;

  // виджеты стартовой страницы
  if (s.newtabWidgets && typeof s.newtabWidgets === 'object') {
    for (const key of WIDGETS) {
      if (typeof s.newtabWidgets[key] === 'boolean') {
        merged.newtabWidgets[key] = s.newtabWidgets[key];
      }
    }
  }

  // конструктор панели
  if (s.headerButtons && typeof s.headerButtons === 'object') {
    for (const key of HEADER_BUTTONS) {
      if (typeof s.headerButtons[key] === 'boolean') {
        merged.headerButtons[key] = s.headerButtons[key];
      }
    }
  }

  // производительность
  if (Number.isFinite(Number(s.tabSleepMinutes))) {
    merged.tabSleepMinutes = Math.min(240, Math.max(0, Math.round(Number(s.tabSleepMinutes))));
  }

  // AdBlock
  if (typeof s.adblockEnabled === 'boolean') merged.adblockEnabled = s.adblockEnabled;
  if (Array.isArray(s.adblockDisabledSites)) {
    merged.adblockDisabledSites = [
      ...new Set(s.adblockDisabledSites.filter(isHost).map((h) => h.toLowerCase())),
    ].slice(0, 2000);
  }

  // загрузки
  if (typeof s.downloadsDir === 'string') merged.downloadsDir = s.downloadsDir.trim().slice(0, 1024);
  if (typeof s.downloadsAlwaysAsk === 'boolean') merged.downloadsAlwaysAsk = s.downloadsAlwaysAsk;
  if (typeof s.downloadsAutoPopover === 'boolean') merged.downloadsAutoPopover = s.downloadsAutoPopover;

  current = merged;
  applyThemeSource(); // смена режима темы применяется мгновенно
  save();
  if (!silent) broadcast();
}

function save() {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 2, settings: current }, null, 2));
  } catch (err) {
    console.warn(`[zirconium] не удалось сохранить настройки: ${err.message}`);
  }
}

function get() {
  return structuredClone(current);
}

/** Разрешённый поисковый движок: {name, template} с учётом custom-шаблона. */
function getSearchInfo() {
  if (current.searchEngine === 'custom' && isTemplate(current.customSearchUrl)) {
    return { name: 'Custom', template: current.customSearchUrl };
  }
  const engine = SEARCH_ENGINES[current.searchEngine] || SEARCH_ENGINES.google;
  return { name: engine.name, template: engine.template };
}

/** Домашняя страница: фирменная «Новая вкладка» или свой URL. */
function getHomePage() {
  if (current.homePage === 'custom' && isHttpUrl(current.customHomeUrl)) {
    return current.customHomeUrl;
  }
  return 'zirconium://newtab/';
}

/** Пакет для UI: настройки + поисковик + локализация + факт. тема. */
function payload() {
  return {
    settings: get(),
    effectiveTheme: effectiveTheme(),
    searchName: getSearchInfo().name,
    searchTemplate: getSearchInfo().template,
    homeUrl: getHomePage(),
    locale: i18n.payload(),
  };
}

/** Рассылка во все интерфейсы + служебные страницы (мгновенное применение). */
function broadcast() {
  const data = payload();
  wm.sendToAllWindows('zr:settings', data);
  // открытые поповеры (меню ⋮, загрузки) — тоже мгновенно
  try {
    require('./popup-layer').broadcast('zr:settings', data);
  } catch {
    /* слой попапов ещё не инициализирован */
  }
  // страницы настроек/стартовой и т.п. слушают тот же пакет
  emitter.emit('changed', data);
}

module.exports = {
  HEADER_BUTTONS,
  WIDGETS,
  UI_STYLES,
  THEME_MODES,
  MD_PALETTES,
  UI_FONTS,
  init,
  get,
  patch,
  payload,
  effectiveTheme,
  getSearchInfo,
  getHomePage,
  broadcast,
  on: (event, listener) => emitter.on(event, listener),
};

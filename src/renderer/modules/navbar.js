/**
 * Navbar — Назад/Вперёд/Обновить, умная адресная строка со звёздочкой
 * закладки и индикатор загрузки.
 *
 * Умная адресная строка: явный URL (со схемой, домен, IP, localhost)
 * открывается как есть; всё остальное уходит в поиск — движок берётся
 * из настроек браузера (Google, Яндекс, DuckDuckGo, Bing или свой).
 */
import { state, subscribe, activeTab, isInternalUrl } from './store.js';
import { t } from './i18n.js';

const btnBack = document.getElementById('btn-back');
const btnForward = document.getElementById('btn-forward');
const btnReload = document.getElementById('btn-reload');
const btnStar = document.getElementById('btn-star');
const address = document.getElementById('address');
const loadingFill = document.getElementById('loading-bar-fill');
// Волна MD3 Expressive — параллельный индикатор (стиль/тумблер управляет
// видимостью через CSS, здесь только синхронизация состояния)
const loadingWave = document.getElementById('loading-wave');

let editing = false; // не перетираем ввод, пока пользователь в адресной строке

export function initNavbar() {
  btnBack.addEventListener('click', () => {
    if (state.activeId != null) window.zirconium.pageAction(state.activeId, 'back');
  });
  btnForward.addEventListener('click', () => {
    if (state.activeId != null) window.zirconium.pageAction(state.activeId, 'forward');
  });
  btnReload.addEventListener('click', () => {
    if (state.activeId == null) return;
    const tab = activeTab();
    window.zirconium.pageAction(state.activeId, tab && tab.loading ? 'stop' : 'reload');
  });

  // Звезда: добавить/удалить текущий сайт в закладки
  btnStar.addEventListener('click', () => {
    const tab = activeTab();
    if (!tab || !tab.url || isInternalUrl(tab.url)) return;
    window.zirconium.toggleBookmark(tab.url, tab.title, tab.favicon);
  });

  // Клик по пилюле адресной строки (не по самому полю) — фокус в ввод,
  // как в больших браузерах. Пилюля целиком no-drag (style.css), поэтому
  // клик по ней никогда не таскает окно.
  document.getElementById('address-wrap').addEventListener('mousedown', (event) => {
    if (event.target !== address && !event.target.closest('button')) {
      event.preventDefault(); // не снимаем фокус с поля ради клика по подложке
      address.focus();
    }
  });

  address.addEventListener('focus', () => {
    editing = true;
    address.select();
  });
  address.addEventListener('blur', () => {
    editing = false;
    syncAddress();
  });
  address.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      const target = resolveAddress(address.value);
      if (target && state.activeId != null) {
        window.zirconium.navigate(state.activeId, target);
        address.blur();
      }
    } else if (event.key === 'Escape') {
      address.blur();
    }
  });

  subscribe(renderNavbar);
  renderNavbar();
}

/** Ctrl+L из страницы или из интерфейса — фокус в адресную строку. */
export function focusAddress() {
  address.focus();
  address.select();
}

function renderNavbar() {
  const tab = activeTab();
  btnBack.disabled = !tab || !tab.canGoBack;
  btnForward.disabled = !tab || !tab.canGoForward;
  btnReload.classList.toggle('is-stop', !!tab && tab.loading);
  btnReload.title = tab && tab.loading ? t('header.stop') : t('header.reload');
  const loading = !!tab && tab.loading;
  loadingFill.classList.toggle('visible', loading);
  if (loadingWave) loadingWave.classList.toggle('visible', loading);

  // Звезда закладки: видна только на обычных страницах, подсвечена, если URL в закладках
  const bookmarked = !!tab && !!tab.url && state.bookmarks.some((b) => b.url === tab.url);
  btnStar.classList.toggle('bookmarked', bookmarked);
  btnStar.classList.toggle('hidden', !tab || !tab.url || isInternalUrl(tab.url));
  btnStar.title = bookmarked ? t('header.removeBookmark') : t('header.addBookmark');

  if (!editing) syncAddress();
  address.placeholder = t('header.addressPlaceholder');
}

/** Показываем URL активной вкладки без схемы и www (как в больших браузерах). */
function syncAddress() {
  const tab = activeTab();
  if (!tab || isInternalUrl(tab.url)) {
    address.value = '';
    return;
  }
  address.value = tab.url.replace(/^https?:\/\//, '').replace(/^www\./, '');
}

/**
 * Умная адресная строка:
 *  - явная схема (https://, http://, file://, about:, data:, ...) — как есть;
 *  - localhost, IP-адрес или домен с зоной -> https://<введённое>;
 *  - всё остальное -> поиск (движок из настроек).
 */
function resolveAddress(raw) {
  const input = (raw || '').trim();
  if (!input) return null;

  if (/^[a-z][a-z0-9+.-]*:/i.test(input)) return input;

  const looksLikeHost =
    !/\s/.test(input) &&
    (/^localhost([:/?#]|$)/i.test(input) ||
      /^\d{1,3}(\.\d{1,3}){3}([:/?#]|$)/.test(input) ||
      /^[^/\s?#:]+\.[a-z]{2,}([/:?#].*)?$/i.test(input));

  if (looksLikeHost) return 'https://' + input;
  return buildSearchUrl(input);
}

function buildSearchUrl(query) {
  const template =
    state.searchTemplate || 'https://www.google.com/search?q=%s';
  const encoded = encodeURIComponent(query);
  return template.includes('%s')
    ? template.replace('%s', encoded)
    : 'https://www.google.com/search?q=' + encoded;
}

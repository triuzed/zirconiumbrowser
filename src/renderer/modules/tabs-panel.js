/**
 * TabsPanel — панель вкладок в шапке: рендер списка, «+», активация,
 * закрытие (× и средней кнопкой мыши), динамик звука (клик — мут),
 * усыплённые вкладки (приглушены, клик — мгновенное пробуждение),
 * контекстное меню вкладки (локализовано, строит main).
 * Фавиконка -> буква хоста -> глобус, при загрузке — спиннер.
 */
import { state, subscribe, isInternalUrl } from './store.js';
import { t } from './i18n.js';

const tabsEl = document.getElementById('tabs');
const newTabBtn = document.getElementById('btn-new-tab');

const GLOBE_SVG =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>';
const SOUND_ON_SVG =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/></svg>';
const SOUND_MUTED_SVG =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19"/><line x1="16" y1="9" x2="22" y2="15"/><line x1="22" y1="9" x2="16" y2="15"/></svg>';

// id -> DOM-элемент вкладки (keyed-обновление, без дёрганья картинок)
const tabEls = new Map();

export function initTabsPanel() {
  newTabBtn.addEventListener('click', () => window.zirconium.newTab());
  subscribe(renderTabs);
  renderTabs();
}

function renderTabs() {
  const seen = new Set();

  for (const tab of state.tabs) {
    seen.add(tab.id);
    let el = tabEls.get(tab.id);
    if (!el) {
      el = buildTabElement(tab.id);
      tabEls.set(tab.id, el);
      tabsEl.appendChild(el);
    }
    updateTabElement(el, tab);
  }

  // закрытые вкладки убираем из DOM
  for (const [id, el] of tabEls) {
    if (!seen.has(id)) {
      el.remove();
      tabEls.delete(id);
    }
  }
}

function buildTabElement(id) {
  const el = document.createElement('div');
  el.className = 'tab';

  const icon = document.createElement('span');
  icon.className = 'tab-icon';
  icon.innerHTML = GLOBE_SVG;

  const title = document.createElement('span');
  title.className = 'tab-title';

  const sound = document.createElement('button');
  sound.className = 'tab-sound hidden';
  sound.type = 'button';
  sound.title = t('tabs.mute');

  const close = document.createElement('button');
  close.className = 'tab-close';
  close.type = 'button';
  close.title = t('header.closeTab');
  close.innerHTML =
    '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><line x1="5" y1="5" x2="19" y2="19"/><line x1="19" y1="5" x2="5" y2="19"/></svg>';

  el.append(icon, title, sound, close);

  el.addEventListener('click', (event) => {
    if (event.target.closest('.tab-close')) return;
    if (event.target.closest('.tab-sound')) return;
    window.zirconium.activateTab(id); // спящая вкладка мгновенно проснётся
  });
  el.addEventListener('auxclick', (event) => {
    // закрытие средней кнопкой мыши, как в больших браузерах
    if (event.button === 1) {
      event.preventDefault();
      window.zirconium.closeTab(id);
    }
  });
  // правый клик — контекстное меню вкладки (локализует main)
  el.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    window.zirconium.tabContext(id, event.screenX, event.screenY);
  });
  close.addEventListener('click', (event) => {
    event.stopPropagation();
    window.zirconium.closeTab(id);
  });
  sound.addEventListener('click', (event) => {
    event.stopPropagation();
    window.zirconium.pageAction(id, 'mute');
  });

  return el;
}

function updateTabElement(el, tab) {
  el.classList.toggle('active', tab.id === state.activeId);
  el.classList.toggle('sleeping', !!tab.sleeping);
  el.classList.toggle('has-audio', !!tab.audible || !!tab.muted);
  el.querySelector('.tab-title').textContent = tab.title || t('header.newTab');

  // подсказка: заголовок + URL, у спящей вкладки — пометка
  const base = tab.url && !isInternalUrl(tab.url) ? `${tab.title}\n${tab.url}` : tab.title;
  el.title = tab.sleeping ? `${t('tabs.sleeping')}\n${base}` : base;

  // динамик звука
  const sound = el.querySelector('.tab-sound');
  const showSound = !!tab.audible || !!tab.muted;
  sound.classList.toggle('hidden', !showSound);
  sound.innerHTML = tab.muted ? SOUND_MUTED_SVG : SOUND_ON_SVG;
  sound.title = tab.muted ? t('tabs.unmute') : t('tabs.mute');

  setFavicon(el.querySelector('.tab-icon'), tab);
}

function setFavicon(iconEl, tab) {
  iconEl.classList.remove('is-loading', 'is-letter');
  iconEl.textContent = '';

  if (tab.loading && !tab.sleeping) {
    iconEl.classList.add('is-loading');
    return;
  }
  if (tab.favicon) {
    const img = document.createElement('img');
    img.src = tab.favicon;
    img.alt = '';
    img.addEventListener('error', () => img.remove());
    iconEl.appendChild(img);
    return;
  }

  // внутренние страницы и без фавиконки: буква хоста или глобус
  let host = '';
  try {
    host = tab.url && !isInternalUrl(tab.url) ? new URL(tab.url).hostname : '';
  } catch {
    host = '';
  }
  if (host) {
    iconEl.textContent = host.charAt(0).toUpperCase();
    iconEl.classList.add('is-letter');
  } else {
    iconEl.innerHTML = GLOBE_SVG;
  }
}

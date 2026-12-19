/**
 * BookmarksBar — панель закладок под шапкой: фавиконки + названия.
 * Клик — открыть сайт в активной вкладке, средняя кнопка — в новой,
 * правый клик — системное меню (открыть / открыть в новой вкладке /
 * удалить). Видимость управляется настройкой: Ctrl+Shift+B, кнопка
 * в шапке или страница настроек.
 */
import { state, subscribe } from './store.js';

const barEl = document.getElementById('bookmarks-bar');

const GLOBE_SVG =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>';

export function initBookmarksBar() {
  subscribe(renderBar);
  renderBar();
}

function renderBar() {
  if (!state.bookmarks.length) {
    barEl.innerHTML = '<span class="bm-empty">Закладок пока нет — нажмите ☆ в адресной строке</span>';
    return;
  }

  barEl.textContent = '';
  for (const bm of state.bookmarks) {
    barEl.appendChild(buildItem(bm));
  }
}

function buildItem(bm) {
  const el = document.createElement('div');
  el.className = 'bm-item';
  el.title = `${bm.title}\n${bm.url}`;

  const icon = document.createElement('span');
  icon.className = 'bm-icon';
  if (bm.favicon) {
    const img = document.createElement('img');
    img.src = bm.favicon;
    img.alt = '';
    img.addEventListener('error', () => {
      img.remove();
      fillFallbackIcon(icon, bm);
    });
    icon.appendChild(img);
  } else {
    fillFallbackIcon(icon, bm);
  }

  const title = document.createElement('span');
  title.className = 'bm-title';
  title.textContent = bm.title;

  el.append(icon, title);

  // клик — открыть в активной вкладке
  el.addEventListener('click', () => {
    if (state.activeId != null) window.zirconium.navigate(state.activeId, bm.url);
  });
  // средняя кнопка — в новой вкладке
  el.addEventListener('auxclick', (event) => {
    if (event.button === 1) {
      event.preventDefault();
      window.zirconium.newTab(bm.url);
    }
  });
  // правый клик — системное меню закладки (main строит Menu.popup)
  el.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    window.zirconium.bookmarkContext(bm.id);
  });

  return el;
}

function fillFallbackIcon(iconEl, bm) {
  let host = '';
  try {
    host = new URL(bm.url).hostname;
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

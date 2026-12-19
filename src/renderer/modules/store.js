/**
 * Store — минимальное хранилище состояния UI:
 * одно дерево + подписки. Единственный источник правды для панелей.
 */

const listeners = new Set();

export const state = {
  isIncognito: false,
  activeId: null,
  tabs: [],
  bookmarks: [],
  extensions: [],
  settings: null,
  searchName: 'Google',
  searchTemplate: 'https://www.google.com/search?q=%s',
  homeUrl: 'zirconium://newtab/',
  maximized: false,
  fullscreen: false,
  adblock: null, // { enabled, blockedTotal, disabledSites, … }
  vpn: null, // { connected, server, … }
  downloadsRing: null, // { active, percent, indeterminate }
};

export function setState(patch) {
  Object.assign(state, patch);
  for (const listener of listeners) listener(state);
}

export function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function activeTab() {
  return state.tabs.find((tab) => tab.id === state.activeId) || null;
}

/** Внутренние страницы браузера — не закладируются, адресная строка пустая. */
export function isInternalUrl(url) {
  return (
    typeof url === 'string' &&
    (url.startsWith('zr://') || url.startsWith('zirconium://') || url === 'about:blank')
  );
}

/**
 * Header — правый блок инструментов шапки:
 *   контейнер расширений (только когда установлены), VPN (индикатор
 *   подключения + компактный поповер), Загрузки (downloads-btn.js),
 *   Инкогнито (всегда видимая и кликабельная), меню ⋮ (menu.js)
 *   и кнопки окна.
 *
 * Логотип слева (настоящий icon.png / incognito.png) — переход на
 * домашнюю страницу. Кнопки VPN/Загрузок/Инкогнито можно скрыть
 * конструктором панели (Настройки → Внешний вид); расширения
 * скрываются автоматически, когда их нет.
 */
import { state, subscribe } from './store.js';
import { t } from './i18n.js';

export function initHeader() {
  // Логотип Zirconium — домашняя страница в новой вкладке
  document.getElementById('btn-home').addEventListener('click', () => {
    window.zirconium.newTab(state.homeUrl || 'zirconium://newtab/');
  });

  // Кнопки управления окном
  document.getElementById('btn-minimize').addEventListener('click', () => {
    window.zirconium.windowMinimize();
  });
  document.getElementById('btn-toggle-maximize').addEventListener('click', () => {
    window.zirconium.windowToggleMaximize();
  });
  document.getElementById('btn-close').addEventListener('click', () => {
    window.zirconium.windowClose();
  });

  // Инкогнито — всегда видимая и кликабельная кнопка
  document.getElementById('btn-incognito').addEventListener('click', () => {
    window.zirconium.openIncognitoWindow();
  });

  // VPN — компактный поповер (как у расширений) у кнопки
  document.getElementById('btn-vpn').addEventListener('click', (event) => {
    const rect = event.currentTarget.getBoundingClientRect();
    window.zirconium.vpnPopover(rect.left + rect.width / 2);
  });

  subscribe(renderHeader);
  renderHeader();
}

function renderHeader() {
  document.body.classList.toggle('is-maximized', !!state.maximized);
  document.getElementById('btn-toggle-maximize').title = state.maximized
    ? t('header.restore')
    : t('header.maximize');

  // Конструктор панели: видимость кнопок VPN/Загрузок/Инкогнито
  // (расширениями управляет наличие установленных, меню ⋮ — всегда на месте)
  const hb = (state.settings && state.settings.headerButtons) || {};
  document
    .getElementById('btn-vpn')
    .classList.toggle('hidden', hb.vpn === false);
  document
    .getElementById('btn-downloads')
    .classList.toggle('hidden', hb.downloads === false);
  document
    .getElementById('btn-incognito')
    .classList.toggle('hidden', hb.incognito === false);

  // Индикатор VPN: зелёная точка, когда подключено
  document
    .getElementById('btn-vpn')
    .classList.toggle('is-connected', !!(state.vpn && state.vpn.connected));

  renderExtensions();
}

/**
 * Иконки расширений 32×32: контейнер виден ТОЛЬКО когда расширения
 * установлены (никаких пазлов-заглушек). Клик — popup расширения
 * (тоже в общем слое попапов поверх страницы).
 */
function renderExtensions() {
  const strip = document.getElementById('ext-strip');
  const hb = (state.settings && state.settings.headerButtons) || {};
  const extensions = (state.extensions || []).filter((x) => x.enabled !== false);
  const allowed = hb.extensions !== false && !state.isIncognito && extensions.length > 0;

  strip.classList.toggle('has-ext', allowed);
  if (!allowed) {
    strip.textContent = '';
    return;
  }

  const seen = new Set();
  for (const ext of extensions) {
    seen.add(ext.id);
    let btn = strip.querySelector(`[data-ext-id="${ext.id}"]`);
    if (!btn) {
      btn = document.createElement('button');
      btn.className = 'ext-btn';
      btn.type = 'button';
      btn.dataset.extId = ext.id;
      if (ext.icon) {
        const img = document.createElement('img');
        img.src = ext.icon; // base64 data URL из manifest
        img.alt = '';
        btn.appendChild(img);
      } else {
        btn.textContent = (ext.name || '?').charAt(0).toUpperCase();
        btn.classList.add('is-letter');
      }
      btn.addEventListener('click', () => {
        const rect = btn.getBoundingClientRect();
        window.zirconium.extPopup(ext.id, rect.left + rect.width / 2);
      });
      strip.appendChild(btn);
    }
    btn.title = ext.name + (ext.version ? ` (v${ext.version})` : '');
  }
  // убираем удалённые/выключенные
  for (const btn of [...strip.children]) {
    if (btn.dataset.extId && !seen.has(btn.dataset.extId)) btn.remove();
  }
}

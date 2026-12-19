/**
 * Infobar — выезжающие панели под шапкой:
 *   1) «Сохранить пароль для [домен]?» — кнопки Сохранить / Не сейчас;
 *   2) обновление браузера: новая версия, прогресс загрузки,
 *      кнопка «Перезапустить и обновить».
 *
 * Все тексты локализуются (t из modules/i18n.js — язык меняется мгновенно).
 * Панели живут в #infobars; высота хрома пересчитывается автоматически
 * (ResizeObserver в renderer.js видит изменение #chrome).
 */
import { t } from './i18n.js';

const zr = window.zirconium;

const passwordRow = document.getElementById('infobar-password');
const updateRow = document.getElementById('infobar-update');

let currentOffer = null; // { offerId, host, login, mode }

const KEY_ICON =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="15" r="4"/><path d="M10.8 12.2 20 3l1.4 1.4M16.5 6.5l2 2M14 9l2 2"/></svg>';
const DOWN_ICON =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="3" x2="12" y2="15"/></svg>';

export function initInfobar() {
  // ---- пароли ----
  zr.onPasswordOffer((offer) => {
    if (!offer || !offer.offerId) return;
    currentOffer = offer;
    renderPasswordRow();
  });
  zr.onPasswordDismiss(() => {
    currentOffer = null;
    renderPasswordRow();
  });

  // ---- обновления ----
  zr.onUpdateState((state) => renderUpdateRow(state));
}

function renderPasswordRow() {
  passwordRow.textContent = '';
  if (!currentOffer) {
    passwordRow.classList.add('hidden');
    return;
  }
  const { offerId, host, login, mode } = currentOffer;

  const icon = document.createElement('span');
  icon.className = 'ib-icon';
  icon.innerHTML = KEY_ICON;

  const text = document.createElement('span');
  text.className = 'ib-text';
  const label =
    mode === 'update'
      ? t('infobar.updatePassword', { host })
      : t('infobar.savePassword', { host });
  text.append(
    document.createTextNode(label + ' '),
    (() => {
      const loginEl = document.createElement('span');
      loginEl.className = 'ib-login';
      loginEl.textContent = login;
      return loginEl;
    })()
  );

  const save = document.createElement('button');
  save.className = 'ib-btn primary';
  save.type = 'button';
  save.textContent = mode === 'update' ? t('common.save') : t('common.save');
  save.addEventListener('click', () => {
    zr.passwordResponse(offerId, true);
    currentOffer = null;
    renderPasswordRow();
  });

  const later = document.createElement('button');
  later.className = 'ib-btn';
  later.type = 'button';
  later.textContent = t('infobar.notNow');
  later.addEventListener('click', () => {
    zr.passwordResponse(offerId, false);
    currentOffer = null;
    renderPasswordRow();
  });

  const close = document.createElement('button');
  close.className = 'ib-close';
  close.type = 'button';
  close.title = t('common.close');
  close.innerHTML =
    '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg>';
  close.addEventListener('click', () => {
    zr.passwordResponse(offerId, false);
    currentOffer = null;
    renderPasswordRow();
  });

  passwordRow.append(icon, text, save, later, close);
  passwordRow.classList.remove('hidden');
}

function renderUpdateRow(state) {
  if (!state) return;
  const visible = ['available', 'downloading', 'ready'].includes(state.status);
  if (!visible) {
    updateRow.classList.add('hidden');
    return;
  }

  updateRow.textContent = '';
  const icon = document.createElement('span');
  icon.className = 'ib-icon';
  icon.innerHTML = DOWN_ICON;

  const text = document.createElement('span');
  text.className = 'ib-text';
  const progress = document.createElement('span');
  progress.className = 'ib-progress';
  const fill = document.createElement('span');
  fill.className = 'ib-progress-fill';
  progress.appendChild(fill);

  let actionButton = null;

  if (state.status === 'available') {
    text.textContent = t('infobar.updateAvailable', { version: state.version || '' });
  } else if (state.status === 'downloading') {
    text.textContent = t('infobar.downloading', {
      version: state.version || '',
      percent: state.percent || 0,
    });
    fill.style.width = `${state.percent || 0}%`;
  } else if (state.status === 'ready') {
    text.textContent = t('infobar.updateReady', { version: state.version || '' });
    fill.style.width = '100%';
    actionButton = document.createElement('button');
    actionButton.className = 'ib-btn primary';
    actionButton.type = 'button';
    actionButton.textContent = t('infobar.restartUpdate');
    actionButton.addEventListener('click', () => zr.updateRestart());
  }

  const close = document.createElement('button');
  close.className = 'ib-close';
  close.type = 'button';
  close.title = t('infobar.hide');
  close.innerHTML =
    '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg>';
  close.addEventListener('click', () => updateRow.classList.add('hidden'));

  updateRow.append(icon, text);
  if (state.status !== 'ready') updateRow.appendChild(progress);
  if (actionButton) updateRow.appendChild(actionButton);
  updateRow.appendChild(close);
  updateRow.classList.remove('hidden');
}

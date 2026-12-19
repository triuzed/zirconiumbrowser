/**
 * DownloadsBtn — кнопка загрузок в шапке: круговой прогресс активных
 * скачиваний вокруг иконки, счётчик, поповер по клику
 * (активные + недавние, пауза/продолжение/отмена, «Открыть папку»).
 */
import { state, setState, subscribe } from './store.js';

const RING_LENGTH = 81.68; // 2πr, r = 13

export function initDownloadsBtn() {
  document.getElementById('btn-downloads').addEventListener('click', (event) => {
    const rect = event.currentTarget.getBoundingClientRect();
    window.zirconium.downloadsPopover(rect.left + rect.width / 2);
  });

  window.zirconium.onDownloadsRing((ring) => {
    setState({ downloadsRing: ring });
  });

  subscribe(renderRing);
  renderRing();
}

function renderRing() {
  const btn = document.getElementById('btn-downloads');
  const badge = document.getElementById('downloads-badge');
  const fill = document.getElementById('dl-ring-fill');
  const ring = state.downloadsRing;

  const active = ring ? ring.active : 0;
  btn.classList.toggle('is-active', active > 0);
  if (active > 0) {
    badge.textContent = String(active);
    const percent = ring.indeterminate ? 12 : Math.max(4, ring.percent);
    // индeterminate — небольшой фиксированный сегмент, крутится не будет,
    // но видно, что загрузка идёт без известного размера
    fill.style.strokeDashoffset = String(RING_LENGTH * (1 - percent / 100));
  } else {
    badge.textContent = '';
    fill.style.strokeDashoffset = String(RING_LENGTH);
  }
}

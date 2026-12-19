/**
 * zrTheme — общее применение оформления для ВСЕХ страниц Zirconium:
 * шапки (index.html), служебных страниц (newtab/settings/…) и
 * поповеров (меню ⋮, загрузки).
 *
 * Управляет измерениями внешнего вида:
 *   data-theme="dark|light"   — режим темы (с учётом «Как в системе»);
 *   data-style="md3|classic"  — Material Design 3 Expressive или
 *                              стандартный вид классического браузера;
 *   body.no-shapes            — анимированные фигуры MD3 Expressive
 *                              выключены (тумблер в настройках);
 *   body.no-anim              — все анимации/переходы интерфейса выключены.
 *
 * Палитры Material You задают полный набор акцентных переменных
 * (--md-primary, --md-on-primary, --md-primary-container,
 * --md-on-primary-container); свой цвет выводится из настроек accent.
 *
 * Дизайн-настройки (Настройки → Внешний вид → Дизайн):
 *   --md-radius-card/--md-radius-small — скругление карточек/полей;
 *   --md-glass   — стеклянный блик шапки (только в UI шапки);
 *   --md-font    — шрифт интерфейса;
 *   --md-zoom    — масштаб служебных страниц zirconium:// (только они:
 *                  шапка и поповеры раскладываются в пикселях окна).
 *
 * Скрипт самодостаточен и работает в любом контексте:
 *   - интерфейс шапки и поповеры (preload.js): настройки приходят
 *     событием zr:settings;
 *   - страницы вкладок (tab-preload.js): getPageConfig() + zr:settings.
 */
(function () {
  'use strict';

  // ---- Палитры Material You (тёмная и светлая пары контейнеров) ----
  var PALETTES = {
    // Стальной синий — фирменная, под логотип Zr
    steel: {
      primary: '#a8c7fa',
      dark: { container: '#2b313d', onContainer: '#a8c7fa' },
      light: { container: '#d3e3fd', onContainer: '#0a3057' },
    },
    // Монохромный графит — под чёрно-белый знак Zr
    graphite: {
      primary: '#c4c6cf',
      dark: { container: '#33363d', onContainer: '#c4c6cf' },
      light: { container: '#e0e2e9', onContainer: '#2e3138' },
    },
    // Изумрудный
    emerald: {
      primary: '#a8dab0',
      dark: { container: '#1f3a26', onContainer: '#a8dab0' },
      light: { container: '#c4eed0', onContainer: '#0d5e34' },
    },
    // Фиолетовый
    purple: {
      primary: '#d0bcff',
      dark: { container: '#43325e', onContainer: '#d0bcff' },
      light: { container: '#e9ddff', onContainer: '#4a2d7a' },
    },
    // Янтарный
    amber: {
      primary: '#ffd8a8',
      dark: { container: '#4f3c1c', onContainer: '#ffd8a8' },
      light: { container: '#ffdfae', onContainer: '#7a5410' },
    },
  };

  // ---- Утилиты цвета (без зависимостей) ----

  function hexToRgb(hex) {
    var n = parseInt(String(hex).replace('#', ''), 16);
    if (isNaN(n)) return [0, 0, 0];
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  function rgbToHex(rgb) {
    return (
      '#' +
      rgb
        .map(function (v) {
          var h = Math.max(0, Math.min(255, Math.round(v))).toString(16);
          return h.length === 1 ? '0' + h : h;
        })
        .join('')
    );
  }

  function mix(a, b, ratio) {
    var ca = hexToRgb(a);
    var cb = hexToRgb(b);
    return rgbToHex([
      ca[0] + (cb[0] - ca[0]) * ratio,
      ca[1] + (cb[1] - ca[1]) * ratio,
      ca[2] + (cb[2] - ca[2]) * ratio,
    ]);
  }

  function luminance(hex) {
    var rgb = hexToRgb(hex);
    return (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
  }

  /** Свой акцентный цвет → полный набор MD3-переменных. */
  function paletteFromAccent(accent, theme) {
    var primary = accent || '#a8c7fa';
    var base = theme === 'light' ? '#f8f9fa' : '#1b1c20';
    var container = mix(primary, base, 0.82); // приглушённый контейнер
    var onPrimary = luminance(primary) > 0.55 ? '#10312f' : '#f4f4f6';
    return {
      primary: primary,
      onPrimary: onPrimary,
      container: container,
      onContainer: mix(primary, base, 0.25),
    };
  }

  // ---- Шрифты интерфейса (Настройки → Внешний вид → Шрифт) ----
  var FONT_STACKS = {
    default: "'Segoe UI', system-ui, -apple-system, sans-serif",
    system: "system-ui, -apple-system, 'Segoe UI', sans-serif",
    arial: 'Arial, Helvetica, sans-serif',
    verdana: 'Verdana, Geneva, sans-serif',
    georgia: "Georgia, 'Times New Roman', serif",
    times: "'Times New Roman', Times, serif",
    mono: "ui-monospace, Consolas, 'Courier New', monospace",
  };

  // ---- Применение ----

  function apply(payload) {
    var s = (payload && payload.settings) || {};
    var theme = payload && payload.effectiveTheme ? payload.effectiveTheme : 'dark';
    var style = s.uiStyle === 'classic' ? 'classic' : 'md3';
    var root = document.documentElement;
    root.setAttribute('data-theme', theme);
    root.setAttribute('data-style', style);
    if (document.body) {
      document.body.classList.toggle('no-shapes', s.mdShapes === false);
      document.body.classList.toggle('no-anim', s.uiAnimations === false);
    }

    // Палитра Material You (или свой акцентный цвет)
    var palette = PALETTES[s.mdPalette] || PALETTES.steel;
    var pair = theme === 'light' ? palette.light : palette.dark;
    var values = {
      '--md-primary': palette.primary,
      '--md-on-primary': luminance(palette.primary) > 0.55 ? '#10312f' : '#f4f4f6',
      '--md-primary-container': pair.container,
      '--md-on-primary-container': pair.onContainer,
    };
    if (!PALETTES[s.mdPalette] && s.accent) {
      var custom = paletteFromAccent(s.accent, theme);
      values['--md-primary'] = custom.primary;
      values['--md-on-primary'] = custom.onPrimary;
      values['--md-primary-container'] = custom.container;
      values['--md-on-primary-container'] = custom.onContainer;
    }

    // ---- Дизайн-настройки ----
    // Скругление: 0 = строго прямоугольные карточки и поля.
    var radius = Number(s.radius);
    if (!isFinite(radius)) radius = 16;
    radius = Math.max(0, Math.min(24, Math.round(radius)));
    values['--md-radius-card'] = radius + 'px';
    values['--md-radius-small'] = Math.max(0, radius - 4) + 'px';

    // Стеклянный блик шапки (потребляется в style.css — фон самого #header;
    // оверлей ::after над drag-зоной шапки на Windows расширял область
    // перетаскивания и «убивал» клики по всей шапке — поэтому только фон).
    var glass = Number(s.glass);
    if (!isFinite(glass)) glass = 0.06;
    glass = Math.max(0, Math.min(0.25, glass));
    values['--zr-glass'] = glass;
    values['--zr-glass-soft'] = Math.round(glass * 0.35 * 1000) / 1000;

    // Шрифт интерфейса.
    values['--md-font'] = FONT_STACKS[s.uiFont] || FONT_STACKS.default;

    // Масштаб — ТОЛЬКО для служебных страниц zirconium:// (не шапка и
    // не поповеры: их геометрию в пикселях окна считает main-процесс).
    if (location.protocol === 'zirconium:') {
      var scale = Number(s.uiScale);
      if (!isFinite(scale)) scale = 1;
      values['--md-zoom'] = Math.max(0.85, Math.min(1.15, scale));
    }

    for (var key in values) {
      root.style.setProperty(key, values[key]);
    }
  }

  window.zrTheme = { apply: apply, PALETTES: PALETTES };

  // ---- Инициализация в любом контексте ----
  var zr = window.zirconium;
  if (zr && typeof zr.getPageConfig === 'function') {
    zr
      .getPageConfig()
      .then(function (cfg) {
        if (cfg) apply({ settings: cfg.settings, effectiveTheme: cfg.effectiveTheme });
      })
      .catch(function () {
        /* остаёмся на дефолте из CSS */
      });
  }
  if (zr && typeof zr.onSettings === 'function') {
    zr.onSettings(function (payload) {
      if (payload) apply(payload);
    });
  }
})();

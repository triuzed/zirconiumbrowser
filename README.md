# Zirconium — 1.0 Release (Этап 5)

Издатель: **triuzed** · Поддержка: galkatt639@gmail.com · GitHub: triuzed/zirconiumbrowser

Кастомный десктопный браузер на Electron с двумя стилями оформления — **Material Design 3 Expressive** (по умолчанию) и **Стандартным** видом классического браузера, темами **Тёмная / Светлая / Как в системе** (`nativeTheme`) и палитрами **Material You** — всё применяется мгновенно, без перезапуска. Плоские слои поверхности без градиентов и бликов: **BaseWindow + WebContentsView**, однострочная шапка, полноценный **Инкогнито**, реальные **Chrome-расширения** через `electron-chrome-extensions`, AdBlock, компактный VPN-поповер с поддержкой **HTTPS-прокси**, Tab Sleeping, i18n на 10 языках и полный набор горячих клавиш.

## Что в релизе 1.0

- **Material Design 3 (Dark)**: палитра Surface `#111214` / Container `#1b1c20` / `#24262b`, акцент — мягкий стальной `#a8c7fa` (тёмно-синие контейнеры `#0842a0` / `#2b313d` для активных состояний), пилюли (`9999px`) для адресной строки и переключателей, `12–16px` для карточек и поповеров. Ни одного градиента и блика в интерфейсе.
- **Разгруженная однострочная шапка** (44px): жёсткая сетка `flex; gap: 6px`, вкладки сжимаются (`flex: 1; min-width: 0; overflow-x: auto`), правый блок **никогда не переносится** (`flex-shrink: 0; nowrap; no-drag`). Справа только: контейнер расширений (виден, когда установлены), VPN (индикатор подключения), Загрузки (кольцевой прогресс), Инкогнито (всегда видимая), меню **⋮** и кнопки окна. Настоящий логотип проекта (`icon.png` / `incognito.png`) — в шапке и на стартовой странице.
- **Меню ⋮ и поповеры — в отдельном слое**: главное меню (`zr://ui/menu.html`), VPN и Загрузки рендерятся отдельными `WebContentsView` через общий слой попапов (`src/main/popup-layer.js`): в Electron последний добавленный вид всегда поверх, поэтому меню больше не обрезается границей шапки и не перекрывается активным сайтом (слой пере-добавляется поверх новых вкладок). Внутри меню: Новая вкладка, Новое окно Инкогнито, Закладки (вкл/выкл), AdBlocker (счётчик + тумблер), VPN/Proxy, Загрузки, Пароли, PiP (при видео), Настройки.
- **Компактный VPN-поповер** (~320px, как у расширений): большая кнопка питания, выбор сервера из подписки с пингом, вставка ссылки-подписки и **свой прокси** (`https://` / `http://` / `socks5://` + `login:password`; авторизация передаётся через событие `app.on('login')`). HTTPS-прокси поддержан и в подписках: `https://host:port` уходит в `session.setProxy()` как есть.
- **Материальные фигуры MD3 Expressive** (тумблер в настройках): плавно вращающаяся и деформирующаяся SVG-фигура (сквиркл → мягкий клевер → многоугольник) за логотипом на стартовой странице, фигурные контейнеры иконок быстрых ссылок (морфинг при наведении), волнистый морфинг-индикатор загрузки вкладки. В классическом стиле декоративных фигур нет.
- **Настоящие Chrome-расширения**: библиотека `electron-chrome-extensions` даёт расширениям живые `chrome.tabs`, `chrome.windows`, `chrome.action`, `chrome.webRequest`, `chrome.storage`… — привязано к сессии `persist:zirconium-main` и каждой вкладке (BaseWindow подходит: окно используется библиотекой только как ключ). Попапы открываются по клику на иконку.
- **Инкогнито по-настоящему**: кнопка в шапке и `Ctrl+Shift+N` открывают новое `BaseWindow` с сессией `session.fromPartition('incognito-' + Date.now())` (без `persist:` — всё в памяти), иконкой `build/incognito.ico` и MD3-бейджем «Инкогнито».
- **Домашняя страница**: реальные фавиконки через `https://www.google.com/s2/favicons?domain=…&sz=64` (запасной SVG-глобус при недоступности), **редактируемые быстрые ссылки** (кнопка ⋮ на карточке → изменение/удаление, сохранение в `userData/quick-links.json`), карточка «+ Добавить сайт» с модальным окном MD3 (название + URL), часы, поиск.
- **Настройки с боковой навигацией** (MD3 Navigation Drawer, 6 разделов): **Основные** (поисковик, домашняя, язык, обновления, издатель `triuzed`), **Внешний вид** (стиль **MD3 Expressive / Стандартный**, тема Тёмная/Светлая/Как в системе, палитры Material You, тумблер морфинг-фигур, панель закладок, конструктор кнопок шапки), **Приватность и защита** (AdBlock, пароли `safeStorage`, очистка данных), **Сеть и VPN** (клиент, умный маршрут), **Загрузки и файлы** (папка, «спрашивать путь»), **Расширения и Dev** (установка `.zip`, тумблеры, JS/CSS-скрипты по доменам).
- **Полный набор горячих клавиш** (`before-input-event` на каждой вкладке + зеркало в шапке): `Ctrl+T`, `Ctrl+W`/`Ctrl+F4`, `Ctrl+Shift+T` (восстановить закрытую), `Ctrl+Tab`/`Ctrl+Shift+Tab`, `Ctrl+1..8`/`Ctrl+9`, `Ctrl+L`/`Alt+D`, `Ctrl+Shift+N`, `Ctrl+Shift+B`, `Ctrl+J` (Загрузки), `Ctrl+H` (История), `Ctrl+,` (Настройки), `F5`/`Ctrl+R`, `Ctrl+Shift+R` (без кэша), `F12`/`Ctrl+Shift+I`.
- Всё из предыдущих этапов: AdBlock на 130k+ правилах EasyList/RuAdList, VPN/прокси по подписке (socks5/http/vless/vmess/trojan, ядро Xray/sing-box из `bin/`, умный маршрут PAC), Tab Sleeping, PiP + мут вкладки, пароли, закладки, автообновление, Watchdog с фирменным окном отчёта (издатель указан и там), 10 языков с мгновенным переключением.

## Запуск

```bash
npm install
npm start
```

Сборка установщика и публикация обновления:

```bash
npm run dist   # electron-builder: NSIS (иконка build/icon.ico) + GitHub Releases
```

## Структура

```
zirconium/
├── main.js                     # вход: userData, флаги Chromium, watchdog, порядок запуска
├── preload.js                  # мост UI: window.zirconium (шапка, меню ⋮, поповеры)
├── package.json                # издатель triuzed, v1.0.0
├── build/                      # icon.ico, incognito.ico — иконки окон и сборки
├── locales/                    # 10 языков (ru, en, zh, es, de, fr, pt, ja, ko, uk)
├── src/
│   ├── main/
│   │   ├── ui-protocol.js      # zr:// + zirconium:// (newtab, settings, vpn,
│   │   │                       #   downloads, history, netlog, crash)
│   │   ├── window-manager.js   # мультиокна (BaseWindow), иконки .ico
│   │   ├── tab-manager.js      # вкладки: все горячие клавиши, undo-close,
│   │   │                       #   Tab Sleeping, медиа, история, краш-экран
│   │   ├── chrome-extensions.js # electron-chrome-extensions: chrome.* API
│   │   ├── quick-links.js       # редактируемые ссылки стартовой (JSON)
│   │   ├── history.js          # история посещений (Ctrl+H)
│   │   ├── adblock.js          # EasyList-движок на webRequest
│   │   ├── vpn.js              # подписки, xray/sing-box, PAC, пинг
│   │   ├── downloads.js        # менеджер загрузок, история, поповер
│   │   ├── popup-layer.js     # слой попапов поверх вкладок (меню ⋮, VPN, загрузки)
│   │   ├── popover.js         # поповеры у кнопок шапки (через popup-layer)
│   │   ├── netlog.js           # сетевые логи
│   │   ├── watchdog.js         # краш-окно, издатель triuzed
│   │   ├── i18n.js, settings.js, passwords.js, bookmarks.js, updater.js,
│   │   ├── user-scripts.js, extensions-loader.js, zip.js, ext-popup.js,
│   │   └── ipc.js              # все IPC-каналы (origin-проверки)
│   ├── preload/
│   │   ├── tab-preload.js      # страницы: формы, PiP, ссылки, история, настройки
│   │   └── crash-preload.js    # мост окна отчёта о сбое
│   └── renderer/
│       ├── theme.js           # общий движок тем: стиль/тема/палитра Material You
│       ├── menu.html          # главное меню ⋮ (WebContentsView поверх страницы)
│       ├── vpn-popover.html    # компактный VPN-поповер (~320px)
│       ├── index.html          # шапка MD3: 5 кнопок справа, меню ⋮
│       ├── style.css           # токены MD3 Dark, однострочная сетка
│       ├── md3.css             # общие MD3-компоненты всех страниц
│       ├── newtab.html         # стартовая: фавиконы s2, редактируемые ссылки
│       ├── settings.html       # настройки: боковой навигатор, 6 разделов
│       ├── history.html        # история (Ctrl+H)
│       ├── vpn.html, downloads.html, netlog.html, crash.html, crash-window.html,
│       ├── downloads-popover.html
│       └── modules/            # store, i18n, header, menu, tabs-panel, navbar,
│                               # bookmarks-bar, infobar, downloads-btn, window-drag
├── bin/                        # сюда кладётся ядро xray(.exe) / sing-box(.exe)
└── extensions/                 # расширения Chrome (подпапки с manifest.json)
```

## Горячие клавиши

| Действие | Сочетание |
| --- | --- |
| Новая вкладка | `Ctrl+T` |
| Закрыть вкладку | `Ctrl+W` / `Ctrl+F4` |
| Восстановить закрытую вкладку | `Ctrl+Shift+T` |
| Переключение вкладок | `Ctrl+Tab` / `Ctrl+Shift+Tab`, `Ctrl+1..8`, `Ctrl+9` (последняя) |
| Адресная строка | `Ctrl+L` / `Alt+D` |
| Окно Инкогнито | `Ctrl+Shift+N` |
| Панель закладок | `Ctrl+Shift+B` |
| Загрузки / История / Настройки | `Ctrl+J` / `Ctrl+H` / `Ctrl+,` |
| Обновить / без кэша | `F5` / `Ctrl+R` / `Ctrl+Shift+R` |
| DevTools | `F12` / `Ctrl+Shift+I` |
| Полный экран | `F11` |
| Перетаскивание окна | пустые зоны шапки и полосы вкладок (двойной клик — развернуть) |

## Архитектурные решения

- **BaseWindow + WebContentsView**: интерфейс и страницы — отдельные нативные view; шапка никогда не переносится: правый блок `flex-shrink: 0`, вкладки забирают всё сжатие.
- **electron-chrome-extensions 4.10**: конструктор с `session: persist:zirconium-main` + колбэки `createTab/selectTab/removeTab/createWindow`; `addTab(webContents, baseWindow)` — окно хранится библиотекой только как ключ Map. Инкогнито-вкладки библиотеке не передаются (расширения в Инкогнито не работают — как в больших браузерах до явного разрешения).
- **Меню вместо россыпи иконок**: счётчик AdBlock и тумблер живут прямо в меню ⋮; per-site исключения — в Настройках → Приватность.
- **Quick Links**: отдельный JSON (`userData/quick-links.json`), CRUD по invoke только со стартовой страницы (origin-проверка в main). Фавиконки грузятся страницей через Google s2, ошибка сети → встроенный SVG-глобус.
- **История**: запись в `did-navigate` (только http/https, Инкогнито не пишется), до 3000 записей, поиск и очистка на `zirconium://history`.
- **MD3-токены в одном месте**: `md3.css` подключается всеми внутренними страницами; шапка — `style.css` с теми же токенами. Акцент из настроек переопределяет `--md-primary` везде мгновенно.
- **Watchdog**: первый `uncaughtException` → лог + фирменное окно (издатель triuzed, причина, копия лога, поддержка, перезапуск); падение рендера вкладки → краш-экран с возвратом на исходный URL; падение шапки → перезагрузка интерфейса.
- **Безопасность IPC**: чувствительные каналы проверяют origin отправителя (настройки — `zirconium://settings`, VPN — `zirconium://vpn`, ссылки — `zirconium://newtab`, история — `zirconium://history` и т.д.).

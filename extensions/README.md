# Расширения Chrome

Расширения браузера Zirconium живут в **каталоге данных пользователя**, а не здесь:

- Windows: `%APPDATA%\Zirconium\extensions`
- Linux: `~/.config/Zirconium/extensions`
- macOS: `~/Library/Application Support/Zirconium/extensions`

Это же место открывается по кнопке «Открыть папку расширений» в
Настройки → Расширения и Dev.

Зачем так: в упакованной сборке (electron-builder + asar) папка приложения —
это файл `app.asar`, и создавать каталоги внутри него нельзя (ошибка
«ENOTDIR, not a directory»). Каталог данных всегда настоящий и доступен
для записи — поэтому установка `.zip` / `.crx` перетаскиванием работает и в
разработческой, и в релизной сборке.

Формат:

```
<userData>/extensions/
└── uBlock/
    ├── manifest.json
    └── ...
```

Заметки:

- Все подпапки с `manifest.json` подхватываются при старте
  (`session.loadExtension` с `allowFileAccess: true`) — в dev- и в packaged-сборке.
- При первом запуске после обновления расширения из старого места
  (`<приложение>/extensions`) автоматически переезжают в каталог данных.
- Если по пути вдруг оказался **файл** вместо папки, Zirconium сам его
  переименует и создаст каталог (самолечение ENOTDIR).
- Поддерживается большинство расширений MV2/MV3; `chrome.tabs`,
  `chrome.windows`, `chrome.action` и др. даёт `electron-chrome-extensions`.

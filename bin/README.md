# bin/ — локальное ядро VPN

Для протоколов vless/vmess/trojan положите сюда ядро:

- **Xray**: `xray.exe` (Windows) или `xray` (Linux/macOS) — https://github.com/XTLS/Xray-core
- **sing-box**: `sing-box.exe` / `sing-box` — https://github.com/SagerNet/sing-box

Zirconium сам сгенерирует конфиг и поднимет SOCKS-вход на 127.0.0.1:10808.
Протоколы http:// и socks5:// работают без ядра — напрямую через session.setProxy().

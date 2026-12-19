'use strict';

/**
 * VPN — клиент прокси/VPN по подписке (в стиле Happ).
 *
 * Источники серверов:
 *   - ссылка на подписку: тело — base64-список строк vless:// vmess://
 *     trojan:// socks5:// http:// https:// (или просто строки);
 *   - прямая ссылка любого из этих протоколов (включая https:// и
 *     user:pass@host:port).
 *
 * Подключение:
 *   - http/https/socks5 — напрямую через session.setProxy({proxyRules});
 *     https-прокси передаётся схемой https://host:port, авторизация
 *     login:password — через событие app.on('login');
 *   - vless/vmess/trojan — запускается локальное ядро из папки bin/
 *     (bin/xray(.exe) или bin/sing-box(.exe)), для него генерируется
 *     конфиг с SOCKS-входом на 127.0.0.1:10808, а браузер идёт через
 *     этот локальный порт.
 *
 * «Умный маршрут»: PAC-скрипт — через прокси идут только домены из
 * списка (например YouTube/Discord), остальное напрямую.
 *
 * Пинг сервера — время TCP-подключения к host:port (node net).
 *
 * Состояние рассылается в шапку (кнопка VPN), компактный поповер VPN
 * (zr://ui/vpn-popover.html) и страницу VPN: канал 'zr:vpn-state'.
 */

const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const { app, net: electronNet } = require('electron');
const settings = require('./settings');
const wm = require('./window-manager');
const tm = require('./tab-manager');
const popupLayer = require('./popup-layer');

const LOCAL_HOST = '127.0.0.1';
const LOCAL_PORT = 10808;
const PING_TIMEOUT_MS = 3000;

// сессии, на которые распространяется прокси (постоянная + все инкогнито)
const sessions = new Set();

let servers = []; // [{id, name, scheme, host, port, auth, params}]
let active = null; // сервер, к которому подключены
let connected = false;
let connecting = false;
let coreProcess = null;
let lastError = '';
let activeAuth = null; // { user, pass } — авторизация прокси для app.on('login')
let loginHandlerInstalled = false;

const idOf = (s) => `${s.scheme}://${s.host}:${s.port}`;

// ---------- хранение кэша серверов ----------

function vpnDir() {
  return path.join(app.getPath('userData'), 'vpn');
}

function saveServersCache() {
  try {
    fs.mkdirSync(vpnDir(), { recursive: true });
    fs.writeFileSync(
      path.join(vpnDir(), 'servers.json'),
      JSON.stringify(
        servers.map((s) => ({ ...s, id: undefined })),
        null,
        2
      )
    );
  } catch {
    /* кэш не критичен */
  }
}

function loadServersCache() {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(vpnDir(), 'servers.json'), 'utf8'));
    if (Array.isArray(list)) servers = list.filter((s) => s && s.host && s.port).map(withId);
  } catch {
    servers = [];
  }
}

function withId(s) {
  return { ...s, id: idOf(s) };
}

// ---------- парсинг ссылок ----------

function parseBase64(text) {
  const normalized = String(text).replace(/-/g, '+').replace(/_/g, '/').replace(/\s/g, '');
  try {
    return Buffer.from(normalized, 'base64').toString('utf8');
  } catch {
    return '';
  }
}

/** vmess://BASE64(json) — парсим JSON-параметры. */
function parseVmess(uri) {
  try {
    const json = JSON.parse(parseBase64(uri.replace(/^vmess:\/\//, '')));
    if (!json.add || !json.port || !json.id) return null;
    const port = Number(json.port);
    if (!Number.isFinite(port)) return null;
    return {
      scheme: 'vmess',
      name: json.ps || `${json.add}:${port}`,
      host: String(json.add),
      port,
      auth: { id: String(json.id), aid: Number(json.aid) || 0, security: json.scy || 'auto' },
      params: {
        network: json.net === 'ws' ? 'ws' : 'tcp',
        tls: json.tls === 'tls' || json.tls === true ? 'tls' : 'none',
        sni: json.sni || json.host || '',
        host: json.host || '',
        path: json.path || '/',
      },
    };
  } catch {
    return null;
  }
}

/** vless://uuid@host:port?params#name */
function parseVless(uri) {
  try {
    const url = new URL(uri);
    if (!url.hostname || !url.port) return null;
    const q = url.searchParams;
    return {
      scheme: 'vless',
      name: decodeURIComponent(url.hash.slice(1)) || `${url.hostname}:${url.port}`,
      host: url.hostname,
      port: Number(url.port),
      auth: { id: decodeURIComponent(url.username) },
      params: {
        network: q.get('type') === 'ws' ? 'ws' : 'tcp',
        tls: q.get('security') || 'none',
        sni: q.get('sni') || '',
        host: q.get('host') || '',
        path: q.get('path') || '/',
        pbk: q.get('pbk') || '',
        sid: q.get('sid') || '',
        fp: q.get('fp') || 'chrome',
        flow: q.get('flow') || '',
      },
    };
  } catch {
    return null;
  }
}

/** trojan://password@host:port?params#name */
function parseTrojan(uri) {
  try {
    const url = new URL(uri);
    if (!url.hostname || !url.port) return null;
    const q = url.searchParams;
    return {
      scheme: 'trojan',
      name: decodeURIComponent(url.hash.slice(1)) || `${url.hostname}:${url.port}`,
      host: url.hostname,
      port: Number(url.port),
      auth: { password: decodeURIComponent(url.username) },
      params: {
        network: q.get('type') === 'ws' ? 'ws' : 'tcp',
        tls: q.get('security') === 'none' ? 'none' : 'tls',
        sni: q.get('sni') || '',
        host: q.get('host') || '',
        path: q.get('path') || '/',
      },
    };
  } catch {
    return null;
  }
}

/** socks5:// http:// [user:pass@]host:port#name */
function parseSimple(uri) {
  try {
    const url = new URL(uri);
    if (!url.hostname || !url.port) return null;
    return {
      scheme: url.protocol.replace(':', ''),
      name: decodeURIComponent(url.hash.slice(1)) || `${url.hostname}:${url.port}`,
      host: url.hostname,
      port: Number(url.port),
      auth: url.username ? { user: decodeURIComponent(url.username), pass: decodeURIComponent(url.password) } : null,
      params: {},
    };
  } catch {
    return null;
  }
}

function parseLine(line) {
  const value = String(line).trim();
  if (!value) return null;
  if (value.startsWith('vmess://')) return parseVmess(value);
  if (value.startsWith('vless://')) return parseVless(value);
  if (value.startsWith('trojan://')) return parseTrojan(value);
  if (value.startsWith('socks5://') || value.startsWith('socks://')) return parseSimple(value.replace(/^socks:/, 'socks5:'));
  // https:// — полноценный HTTPS-прокси (наряду с http://):
  // поддерживается и в подписках, и как прямая ссылка.
  if (value.startsWith('http://') || value.startsWith('https://')) return parseSimple(value);
  return null;
}

// ---------- подписка ----------

/** Загрузить подписку/прямой сервер; возвращает {ok, count} или {ok:false, error}. */
async function loadSubscription(url) {
  const value = String(url || '').trim();
  if (!value) return { ok: false, error: 'empty' };

  // прямая ссылка на сервер (включая https://host:port и user:pass@host:port)
  if (/^(vmess|vless|trojan|socks5?|https?|socks4):\/\//i.test(value)) {
    const server = parseLine(value);
    if (!server) return { ok: false, error: 'parse' };
    servers = [withId(server)];
    saveServersCache();
    settings.patch({ vpnSubscriptionUrl: value });
    broadcastState();
    return { ok: true, count: 1 };
  }

  // ссылка на подписку
  try {
    const res = await electronNet.fetch(value, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    let body = (await res.text()).trim();
    // тело без "://" — вероятно base64
    if (!body.includes('://')) {
      const decoded = parseBase64(body);
      if (decoded.includes('://')) body = decoded;
    }
    const list = [];
    for (const line of body.split(/\r?\n/)) {
      const server = parseLine(line);
      if (server) list.push(withId(server));
    }
    if (!list.length) return { ok: false, error: 'no servers' };
    servers = list;
    saveServersCache();
    settings.patch({ vpnSubscriptionUrl: value });
    broadcastState();
    return { ok: true, count: list.length };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// ---------- локальное ядро (xray / sing-box) ----------

function findCore() {
  const roots = [
    path.join(__dirname, '..', '..', 'bin'), // рядом с исходниками
  ];
  if (process.resourcesPath) roots.push(path.join(process.resourcesPath, 'bin')); // упакованная сборка
  const names = process.platform === 'win32'
    ? ['xray.exe', 'sing-box.exe']
    : ['xray', 'sing-box'];
  for (const root of roots) {
    for (const name of names) {
      const candidate = path.join(root, name);
      if (fs.existsSync(candidate)) return { path: candidate, kind: name.includes('xray') ? 'xray' : 'sing-box' };
    }
  }
  return null;
}

/** Конфиг xray: SOCKS-вход 127.0.0.1:10808 -> исходящий прокси-протокол. */
function buildXrayConfig(server) {
  const stream = { network: server.params.network || 'tcp' };
  if (stream.network === 'ws') {
    stream.wsSettings = { path: server.params.path || '/', headers: { Host: server.params.host || server.host } };
  }
  if (server.params.tls === 'tls') {
    stream.security = 'tls';
    stream.tlsSettings = { serverName: server.params.sni || server.host, allowInsecure: false };
  } else if (server.params.tls === 'reality') {
    stream.security = 'reality';
    stream.realitySettings = {
      serverName: server.params.sni || server.host,
      fingerprint: server.params.fp || 'chrome',
      publicKey: server.params.pbk || '',
      shortId: server.params.sid || '',
    };
  }

  let outbound;
  if (server.scheme === 'vless') {
    outbound = {
      protocol: 'vless',
      settings: {
        vnext: [
          {
            address: server.host,
            port: server.port,
            users: [{ id: server.auth.id, encryption: 'none', flow: server.params.flow || '', level: 0 }],
          },
        ],
      },
      streamSettings: stream,
    };
  } else if (server.scheme === 'vmess') {
    outbound = {
      protocol: 'vmess',
      settings: {
        vnext: [
          {
            address: server.host,
            port: server.port,
            users: [{ id: server.auth.id, alterId: server.auth.aid || 0, security: server.auth.security || 'auto', level: 0 }],
          },
        ],
      },
      streamSettings: stream,
    };
  } else if (server.scheme === 'trojan') {
    outbound = {
      protocol: 'trojan',
      settings: { servers: [{ address: server.host, port: server.port, password: server.auth.password }] },
      streamSettings: stream,
    };
  } else {
    throw new Error(`unsupported scheme: ${server.scheme}`);
  }

  return {
    log: { loglevel: 'warning' },
    inbounds: [
      {
        listen: LOCAL_HOST,
        port: LOCAL_PORT,
        protocol: 'socks',
        settings: { auth: 'noauth', udp: true },
      },
    ],
    outbounds: [outbound, { protocol: 'freedom', tag: 'direct' }],
  };
}

/** Конфиг sing-box: тот же SOCKS-вход, схема sing-box. */
function buildSingBoxConfig(server) {
  const tls = server.params.tls === 'tls' || server.params.tls === 'reality'
    ? { enabled: true, server_name: server.params.sni || server.host, insecure: false }
    : null;
  const transport = (server.params.network || 'tcp') === 'ws' ? { type: 'ws', path: server.params.path || '/' } : null;

  let outbound;
  if (server.scheme === 'vless') {
    outbound = { type: 'vless', server: server.host, server_port: server.port, uuid: server.auth.id, tls, transport };
  } else if (server.scheme === 'vmess') {
    outbound = {
      type: 'vmess',
      server: server.host,
      server_port: server.port,
      uuid: server.auth.id,
      security: server.auth.security || 'auto',
      tls,
      transport,
    };
  } else {
    outbound = { type: 'trojan', server: server.host, server_port: server.port, password: server.auth.password, tls, transport };
  }

  return {
    log: { level: 'warn' },
    inbounds: [{ type: 'socks', listen: LOCAL_HOST, listen_port: LOCAL_PORT }],
    outbounds: [outbound, { type: 'direct', tag: 'direct' }],
  };
}

function startCore(server) {
  const core = findCore();
  if (!core) return { ok: false, error: 'core-missing' };

  const config = core.kind === 'xray' ? buildXrayConfig(server) : buildSingBoxConfig(server);
  const configPath = path.join(vpnDir(), 'config.json');
  fs.mkdirSync(vpnDir(), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));

  coreProcess = spawn(core.path, ['run', '-c', configPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  coreProcess.stdout.on('data', () => {});
  coreProcess.stderr.on('data', (d) => {
    const text = d.toString().trim();
    if (text) console.log(`[zirconium] vpn core: ${text}`);
  });
  coreProcess.on('exit', (code) => {
    console.log(`[zirconium] vpn core: завершён (код ${code})`);
    if (connected && active) {
      connected = false;
      active = null;
      lastError = `core exited (${code})`;
      applyProxyToAll({ mode: 'system' }).catch(() => {});
      broadcastState();
    }
  });
  return { ok: true, kind: core.kind };
}

function stopCore() {
  if (!coreProcess) return;
  try {
    coreProcess.kill();
  } catch {
    /* уже завершён */
  }
  coreProcess = null;
}

// ---------- применение прокси ----------

function registerSession(session) {
  sessions.add(session);
  if (connected) applyProxy(session).catch(() => {});
}

/** Строка proxyRules для session.setProxy по схеме. */
function proxyRulesLine(server) {
  const creds = server.auth
    ? `${encodeURIComponent(server.auth.user)}:${encodeURIComponent(server.auth.pass)}@`
    : '';
  const target = `${creds}${server.host}:${server.port}`;
  if (server.scheme === 'socks5' || server.scheme === 'socks') return `socks5://${target}`;
  if (server.scheme === 'https') return `https://${target}`; // HTTPS-прокси
  if (server.scheme === 'http') return `http://${target}`;
  return `socks5://${LOCAL_HOST}:${LOCAL_PORT}`; // vless/vmess/trojan — через локальное ядро
}

/** Токен PAC-скрипта (умный маршрут) по схеме прокси. */
function pacProxyToken(server) {
  if (server.scheme === 'https') return `HTTPS ${server.host}:${server.port}`;
  if (server.scheme === 'http') return `PROXY ${server.host}:${server.port}`;
  if (server.scheme === 'socks5' || server.scheme === 'socks') return `SOCKS5 ${server.host}:${server.port}`;
  return `SOCKS5 ${LOCAL_HOST}:${LOCAL_PORT}`;
}

async function applyProxy(session) {
  const s = settings.get();
  if (!connected || !active) {
    await session.setProxy({ mode: 'system' });
    return;
  }

  const proxyLine = proxyRulesLine(active);

  if (s.vpnSmartRoute && s.vpnSmartDomains.length) {
    // Умный маршрут: PAC — только выбранные домены через прокси
    const pac = buildPac(s.vpnSmartDomains, pacProxyToken(active));
    await session.setProxy({ pacScript: `data:text/plain;charset=utf-8,${encodeURIComponent(pac)}` });
  } else {
    await session.setProxy({ proxyRules: proxyLine });
  }
}

function buildPac(domains, proxyToken) {
  const list = domains.map((d) => `"${d.replace(/"/g, '')}"`).join(',');
  return `function FindProxyForURL(url, host) {
    var proxied = [${list}];
    for (var i = 0; i < proxied.length; i++) {
      var d = proxied[i];
      if (host === d || host.length > d.length && host.slice(host.length - d.length - 1) === '.' + d) {
        return "${proxyToken}; DIRECT";
      }
    }
    return "DIRECT";
  }`;
}

async function applyProxyToAll(proxyConfig) {
  for (const session of sessions) {
    try {
      await session.setProxy(proxyConfig);
    } catch {
      /* сессия могла закрыться */
    }
  }
}

// ---------- публичные действия ----------

/**
 * Ручной прокси из поповера VPN: https:// / http:// / socks5:// +
 * необязательные логин и пароль (передаются в app.on('login')).
 */
async function connectManual({ scheme, host, port, user, pass }) {
  const allowed = ['https', 'http', 'socks5'];
  const cleanScheme = allowed.includes(scheme) ? scheme : 'https';
  const cleanHost = String(host || '').trim().toLowerCase();
  const cleanPort = Math.round(Number(port));
  if (!/^[a-z0-9.-]+$/i.test(cleanHost) || !Number.isFinite(cleanPort) || cleanPort <= 0 || cleanPort > 65535) {
    return { ok: false, error: 'invalid' };
  }
  const server = {
    id: `${cleanScheme}://${cleanHost}:${cleanPort}`,
    name: `${cleanScheme}://${cleanHost}:${cleanPort}`,
    scheme: cleanScheme,
    host: cleanHost,
    port: cleanPort,
    auth: user ? { user: String(user), pass: String(pass || '') } : null,
    params: {},
  };
  // ручной сервер встаёт первым в списке и сразу подключается
  servers = [server, ...servers.filter((s) => s.id !== server.id)].slice(0, 100);
  saveServersCache();
  return connect(server.id);
}

/** Авторизация прокси: Chromium запрашивает логин/пароль через app.on('login'). */
function installLoginHandler() {
  if (loginHandlerInstalled) return;
  loginHandlerInstalled = true;
  app.on('login', (event, _webContents, _details, authInfo, callback) => {
    // Отвечаем только на запросы ПРОКСИ, когда прокси подключён нами.
    if (authInfo && authInfo.isProxy && connected && activeAuth) {
      event.preventDefault();
      callback(activeAuth.user, activeAuth.pass);
    }
  });
}

async function connect(serverId) {
  const server = servers.find((s) => s.id === serverId);
  if (!server) return { ok: false, error: 'server not found' };
  if (connected) await disconnect();

  connecting = true;
  lastError = '';
  broadcastState();
  try {
    if (['vless', 'vmess', 'trojan'].includes(server.scheme)) {
      const coreResult = startCore(server);
      if (!coreResult.ok) {
        connecting = false;
        lastError = 'core-missing';
        broadcastState();
        return { ok: false, error: 'core-missing' };
      }
      // даём ядру подняться
      await new Promise((r) => setTimeout(r, 700));
    }
    connected = true;
    active = server;
    activeAuth = server.auth || null; // для обработчика app.on('login')
    for (const session of sessions) {
      await applyProxy(session);
    }
    settings.patch({ vpnCurrentServer: { name: server.name, scheme: server.scheme, host: server.host, port: server.port } });
    console.log(`[zirconium] vpn: подключено ${server.scheme}://${server.host}:${server.port}`);
    broadcastState();
    return { ok: true };
  } catch (err) {
    connected = false;
    active = null;
    activeAuth = null;
    lastError = err.message;
    stopCore();
    broadcastState();
    return { ok: false, error: err.message };
  } finally {
    connecting = false;
  }
}

async function disconnect() {
  const wasConnected = connected;
  connected = false;
  active = null;
  activeAuth = null;
  stopCore();
  try {
    await applyProxyToAll({ mode: 'system' });
  } catch {
    /* сессии могли закрыться */
  }
  if (wasConnected) console.log('[zirconium] vpn: отключено');
  broadcastState();
  return { ok: true };
}

/** Пинг сервера: время TCP-подключения к host:port. */
function pingServer(serverId) {
  return new Promise((resolve) => {
    const server = servers.find((s) => s.id === serverId);
    if (!server) {
      resolve({ ok: false, ping: -1 });
      return;
    }
    const started = Date.now();
    const socket = new net.Socket();
    const finish = (ok) => {
      socket.destroy();
      resolve({ ok, ping: ok ? Date.now() - started : -1 });
    };
    socket.setTimeout(PING_TIMEOUT_MS);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    try {
      socket.connect(server.port, server.host);
    } catch {
      finish(false);
    }
  });
}

function getServers() {
  return servers.map((s) => ({
    id: s.id,
    name: s.name,
    scheme: s.scheme,
    host: s.host,
    port: s.port,
  }));
}

function payload() {
  const s = settings.get();
  return {
    connected,
    connecting,
    server: active ? { name: active.name, scheme: active.scheme, host: active.host, port: active.port } : null,
    smartRoute: s.vpnSmartRoute,
    smartDomains: s.vpnSmartDomains,
    subscriptionUrl: s.vpnSubscriptionUrl,
    servers: getServers(),
    hasCore: !!findCore(),
    error: lastError,
  };
}

function broadcastState() {
  const data = payload();
  wm.sendToAllWindows('zr:vpn-state', data); // шапки окон (кнопка VPN)
  popupLayer.broadcast('zr:vpn-state', data); // поповер VPN / меню ⋮
  tm.sendToPages('zr:vpn-state', data, { scheme: 'zirconium' });
}

function init() {
  loadServersCache();
  installLoginHandler(); // логин/пароль прокси через app.on('login')
  // ядро из прошлой сессии не переживает перезапуск — прокси сбрасываем
  connected = false;
  active = null;
  activeAuth = null;
  console.log(`[zirconium] vpn: ${servers.length} серверов в кэше`);
}

module.exports = {
  init,
  registerSession,
  loadSubscription,
  connectManual,
  getServers,
  connect,
  disconnect,
  pingServer,
  payload,
  broadcastState,
};

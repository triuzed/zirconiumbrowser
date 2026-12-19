'use strict';

/**
 * Zip — распаковка .zip и .crx без нативных зависимостей.
 *
 * ZIP читается по центральной директории (End of Central Directory):
 * методы 0 (stored) и 8 (deflate) покрывают >99% реальных архивов
 * (PowerShell, 7-Zip, сайт Chrome Web Store). Сжатые данные
 * распаковываются встроенным zlib.inflateRawSync.
 *
 * CRX — это ZIP с подписью перед архивом:
 *   CRX2: 'Cr24' + version(4) + pubKeyLen(4) + sigLen(4) + ключ + подпись + ZIP
 *   CRX3: 'Cr24' + version(4) + headerLen(4) + protobuf-заголовок + ZIP
 * Поэтому сначала отрезаем заголовок и работаем с ZIP дальше.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const EOCD_SIG = 0x06054b50; // PK\x05\x06
const CDE_SIG = 0x02014b50; // PK\x01\x02
const LFH_SIG = 0x04034b50; // PK\x03\x04

/** Отрезает заголовок CRX2/CRX3, если файл — CRX; иначе возвращает как есть. */
function stripCrxHeader(buf) {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'Cr24') return buf;
  const version = buf.readUInt32LE(4);
  if (version === 2) {
    // CRX2: длины ключа и подписи в little-endian
    const pubKeyLen = buf.readUInt32LE(8);
    const sigLen = buf.readUInt32LE(12);
    const zipStart = 16 + pubKeyLen + sigLen;
    if (zipStart >= buf.length) throw new Error('повреждённый CRX2-файл');
    return buf.subarray(zipStart);
  }
  if (version === 3) {
    // CRX3: длина protobuf-заголовка, за ним сразу ZIP
    const headerLen = buf.readUInt32LE(8);
    const zipStart = 12 + headerLen;
    if (zipStart >= buf.length) throw new Error('повреждённый CRX3-файл');
    return buf.subarray(zipStart);
  }
  throw new Error(`неподдерживаемая версия CRX: ${version}`);
}

/** Поиск End of Central Directory (сигнатура сканируется с конца). */
function findEocd(buf) {
  const minStart = Math.max(0, buf.length - 0xffff - 22); // комментарий ≤ 65535 байт
  for (let i = buf.length - 22; i >= minStart; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen <= buf.length) return i;
    }
  }
  throw new Error('это не ZIP-архив (EOCD не найден)');
}

/** Разбор записей центральной директории. */
function readCentralDirectory(buf, eocdOff) {
  const entriesCount = buf.readUInt16LE(eocdOff + 10);
  let cdOff = buf.readUInt32LE(eocdOff + 16);
  const entries = [];

  for (let i = 0; i < entriesCount; i++) {
    if (buf.readUInt32LE(cdOff) !== CDE_SIG) throw new Error('повреждённая центральная директория');
    const flags = buf.readUInt16LE(cdOff + 8);
    const method = buf.readUInt16LE(cdOff + 10);
    const compSize = buf.readUInt32LE(cdOff + 20);
    const nameLen = buf.readUInt16LE(cdOff + 28);
    const extraLen = buf.readUInt16LE(cdOff + 30);
    const commentLen = buf.readUInt16LE(cdOff + 32);
    const localOff = buf.readUInt32LE(cdOff + 42);
    const name = buf.toString('utf8', cdOff + 46, cdOff + 46 + nameLen);

    if (flags & 0x1) throw new Error(`архив с паролем не поддерживается: ${name}`);
    entries.push({ name, method, compSize, localOff });
    cdOff += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** Вырезает сжатые данные записи (по её локальному заголовку). */
function sliceEntryData(buf, entry) {
  if (buf.readUInt32LE(entry.localOff) !== LFH_SIG) {
    throw new Error(`локальный заголовок не найден: ${entry.name}`);
  }
  // Длины в локальном заголовке могут отличаться от центрального — читаем свои.
  const nameLen = buf.readUInt16LE(entry.localOff + 26);
  const extraLen = buf.readUInt16LE(entry.localOff + 28);
  const dataStart = entry.localOff + 30 + nameLen + extraLen;
  return buf.subarray(dataStart, dataStart + entry.compSize);
}

/** Безопасное имя файла: без «..», абсолютных путей и дисков Windows. */
function safeName(name) {
  const normalized = name.replace(/\\/g, '/').replace(/^[a-zA-Z]:\//, '');
  const parts = normalized.split('/').filter((p) => p && p !== '.' && p !== '..');
  if (!parts.length) return null;
  return parts.join('/');
}

/**
 * Распаковка архива (.zip / .crx) в каталог targetDir.
 * Возвращает список записей: { path, size, dir }.
 * Методы 9 (deflate64) и 12 (bzip2) не поддерживаются — на практике
 * в расширениях не встречаются.
 */
function extractArchive(archiveBuffer, targetDir) {
  const buf = stripCrxHeader(Buffer.isBuffer(archiveBuffer) ? archiveBuffer : Buffer.from(archiveBuffer));
  const eocdOff = findEocd(buf);
  const entries = readCentralDirectory(buf, eocdOff);
  const written = [];

  for (const entry of entries) {
    const rel = safeName(entry.name);
    if (!rel) continue; // записи-каталоги и мусор пропускаем
    const isDir = entry.name.endsWith('/');
    const dest = path.join(targetDir, rel);
    if (!dest.startsWith(targetDir + path.sep) && dest !== targetDir) {
      throw new Error(`небезопасный путь в архиве: ${entry.name}`);
    }
    if (isDir) {
      fs.mkdirSync(dest, { recursive: true });
      continue;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });

    const data = sliceEntryData(buf, entry);
    let content;
    if (entry.method === 0) content = data; // stored
    else if (entry.method === 8) content = zlib.inflateRawSync(data); // deflate
    else throw new Error(`метод сжатия ${entry.method} не поддерживается: ${entry.name}`);

    fs.writeFileSync(dest, content);
    written.push({ path: rel, size: content.length, dir: false });
  }
  return written;
}

/** Читает manifest.json из архива, НЕ распаковывая его на диск целиком. */
function readManifestFromArchive(archiveBuffer) {
  const buf = stripCrxHeader(Buffer.isBuffer(archiveBuffer) ? archiveBuffer : Buffer.from(archiveBuffer));
  const eocdOff = findEocd(buf);
  const entries = readCentralDirectory(buf, eocdOff);
  const candidates = entries.filter(
    (e) => !e.name.endsWith('/') && /(^|\/)manifest\.json$/i.test(e.name)
  );
  if (!candidates.length) return null;
  // manifest в корне приоритетнее; иначе — верхнего уровня вложенности
  candidates.sort((a, b) => a.name.split('/').length - b.name.split('/').length);
  const manifestEntry = candidates[0];
  const data = sliceEntryData(buf, manifestEntry);
  const raw =
    manifestEntry.method === 0 ? data : zlib.inflateRawSync(data);
  return {
    manifest: JSON.parse(raw.toString('utf8')),
    rootDir: path.dirname(manifestEntry.name) === '.' ? null : path.dirname(manifestEntry.name),
  };
}

module.exports = { extractArchive, readManifestFromArchive, stripCrxHeader };

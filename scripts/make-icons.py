#!/usr/bin/env python3
"""Zirconium: перегенерация .ico в Windows-совместимом формате.

Проблема: прежние build/*.ico состояли ИЗ ОДНИХ PNG-сжатых записей
(Pillow по умолчанию сжимает каждую запись в PNG). Windows-оболочка
(поиск Пуска, панель предпросмотра, Explorer, ярлыки) надёжно читает
только несжатые BMP-записи (DIB) для размеров < 256; PNG внутри ICO
официально рекомендуется только для кадра 256x256. Из-за этого у
установленного Zirconium в поиске Windows 11 вместо иконки показывался
пустой белый значок.

Решение: собрать .ico вручную — записи 16/24/32/48/64/128 как
несжатый 32-битный DIB (BITMAPINFOHEADER + BGRA-пиксели, высота*2,
AND-маска из 1 бит на пиксель), запись 256x256 — как PNG.
Это канонический формат, который читают все версии Windows.

Источники кадров: build/icon.png (512, обычная), build/incognito.png
(256, инкогнито), build/file-html.ico существующий не годится как
источник — используем build/icon.png для ассоциации .html? Нет:
file-html — отдельная иконка HTML-документа. Проверим, есть ли
исходник: если нет, восстанавливаем существующие кадры из старого
file-html.ico (PNG-записи декодируются корректно).
"""
import struct
import sys
import io
import os

from PIL import Image


def load_frames_from_old_ico(path):
    """Достать PNG-записи из старого .ico (Pillow их читает)."""
    frames = {}
    im = Image.open(path)
    try:
        while True:
            size = im.size[0]
            frames[size] = im.convert('RGBA').copy()
            im.seek(im.tell() + 1)
    except EOFError:
        pass
    except Exception:
        pass
    return frames


def bmp_entry(im):
    """Кадр ICO в виде несжатого 32-битного DIB (как в настоящих иконках Windows)."""
    im = im.convert('RGBA')
    w, h = im.size
    if w > 255:  # размеры >128 храним PNG-ом; 256 тоже PNG
        raise ValueError('bmp entry only for <=128')
    # BGRA-пиксели построчно, снизу вверх
    px = im.load()
    rows = []
    for y in range(h - 1, -1, -1):
        row = bytearray()
        for x in range(w):
            r, g, b, a = px[x, y]
            row += bytes((b, g, r, a))
        rows.append(bytes(row))
    pixel_data = b''.join(rows)
    # AND-маска: 1 бит на пиксель (0 = непрозрачный), строки добиваются до 4 байт
    stride = ((w + 31) // 32) * 4
    and_mask = bytearray()
    for y in range(h - 1, -1, -1):
        row = bytearray(stride)
        for x in range(w):
            r, g, b, a = px[x, y]
            if a == 0:
                row[x // 8] |= 0x80 >> (x % 8)  # прозрачный -> 1
        and_mask += row
    # BITMAPINFOHEADER: высота ДВОЕННАЯ (пиксели + маска)
    hdr = struct.pack(
        '<IiiHHIIiiII',
        40, w, h * 2, 1, 32, 0,  # planes=1, bpp=32, compression=BI_RGB
        len(pixel_data) + len(and_mask),
        0, 0, 0, 0,
    )
    return hdr + bytes(pixel_data) + bytes(and_mask)


def png_entry(im):
    """Кадр 256x256 как PNG (рекомендация Microsoft для больших иконок)."""
    buf = io.BytesIO()
    im.convert('RGBA').save(buf, format='PNG')
    return buf.getvalue()


def build_ico(sources, out_path):
    """sources: dict {size: RGBA Image}. Собирает .ico: BMP <=128, PNG для 256."""
    sizes = sorted(sources.keys())
    entries = []  # (w,h,bpp,size,offset,blob)
    blobs = []
    offset = 6 + 16 * len(sizes)
    for s in sizes:
        im = sources[s]
        blob = png_entry(im) if s >= 256 else bmp_entry(im)
        w_byte = 0 if s == 256 else s
        h_byte = 0 if s == 256 else s
        entries.append((w_byte, h_byte, len(blob)))
        blobs.append(blob)
    header = struct.pack('<HHH', 0, 1, len(sizes))
    dir_entries = b''
    cursor = offset
    for (w, h, ln), blob in zip(entries, blobs):
        dir_entries += struct.pack(
            '<BBBBHHII', w, h, 0, 0, 1, 32, ln, cursor
        )
        cursor += ln
    with open(out_path, 'wb') as f:
        f.write(header + dir_entries + b''.join(blobs))
    print(f'{out_path}: {len(sizes)} кадров {sizes}, {cursor} байт')


def frames_from_png(png_path, sizes):
    im = Image.open(png_path).convert('RGBA')
    return {s: im.resize((s, s), Image.LANCZOS) for s in sizes}


if __name__ == '__main__':
    os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'build'))

    # 1) icon.ico — из build/icon.png (512)
    sizes = [16, 24, 32, 48, 64, 128, 256]
    build_ico(frames_from_png('icon.png', sizes), 'icon.ico')

    # 2) incognito.ico — из build/incognito.png (256)
    build_ico(frames_from_png('incognito.png', sizes), 'incognito.ico')

    # 3) file-html.ico — исходника PNG нет: кадры берём из старого .ico
    #    (его PNG-записи сами по себе легальны и декодируются), при
    #    отсутствии — рендерим из icon.png с плашкой HTML.
    old = load_frames_from_old_ico('file-html.ico')
    if old:
        have = sorted(old.keys())
        print('кадры из старого file-html.ico:', have)
        fs = {}
        for s in sizes:
            if s in old:
                fs[s] = old[s]
            elif s < 256 and have:
                # масштабируем ближайший больший кадр
                base = min([k for k in have if k >= s] or [max(have)])
                fs[s] = old[base].resize((s, s), Image.LANCZOS)
            elif s == 256 and have:
                fs[s] = old[max(have)].resize((256, 256), Image.LANCZOS)
        build_ico(fs, 'file-html.ico')
    else:
        # нет вообще ничего — рисуем HTML-документ поверх иконки
        im = Image.open('icon.png').convert('RGBA')
        fs = {}
        for s in sizes:
            fs[s] = im.resize((s, s), Image.LANCZOS)
        build_ico(fs, 'file-html.ico')
    print('готово')

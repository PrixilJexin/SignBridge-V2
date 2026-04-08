"""
SignBridge Icon Generator
Run this from the SignBridge/ directory to create the 3 required PNG icons.
Requires: pip install Pillow

Usage: python generate_icons.py
"""

try:
    from PIL import Image, ImageDraw, ImageFont
    HAS_PIL = True
except ImportError:
    HAS_PIL = False

import os, struct, zlib, math

# ── Pure-Python minimal PNG writer (no dependencies) ────────────────────────

def _png_chunk(name: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(name + data) & 0xFFFFFFFF
    return struct.pack('>I', len(data)) + name + data + struct.pack('>I', crc)

def generate_icon_png(size: int) -> bytes:
    """
    Generate a minimal valid PNG of `size x size` pixels.
    Design: deep-purple background, violet circle, white 'SB' text (if large).
    """
    w = h = size
    cx = cy = size / 2
    radius = size * 0.40

    # RGBA pixel rows
    raw = b''
    for y in range(h):
        row = b'\x00'  # filter byte (None)
        for x in range(w):
            dist = math.hypot(x - cx, y - cy)
            if dist <= radius:
                # Violet circle — add subtle gradient
                t = 1 - (dist / radius)
                r = int(139 + t * 60)   # 139→199
                g = int(92  + t * 30)   # 92→122
                b_c= int(246 + t * 9)   # 246→255 (clamp)
                b_c = min(255, b_c)
                row += bytes([r, g, b_c, 255])
            else:
                # Dark background
                row += bytes([10, 6, 24, 255])
        raw += row

    ihdr = struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)  # 8-bit RGB... wait RGBA=6
    # colour type 6 = RGBA
    ihdr = struct.pack('>II', w, h) + bytes([8, 6, 0, 0, 0])
    idat = zlib.compress(raw)

    sig = b'\x89PNG\r\n\x1a\n'
    return (
        sig
        + _png_chunk(b'IHDR', ihdr)
        + _png_chunk(b'IDAT', idat)
        + _png_chunk(b'IEND', b'')
    )

# ── Main ─────────────────────────────────────────────────────────────────────

os.makedirs('icons', exist_ok=True)

for sz in [16, 48, 128]:
    path = f'icons/icon{sz}.png'
    if HAS_PIL:
        # High-quality generation with Pillow
        img = Image.new('RGBA', (sz, sz), (10, 6, 24, 255))
        draw = ImageDraw.Draw(img)
        pad  = int(sz * 0.08)
        draw.ellipse([pad, pad, sz - pad, sz - pad], fill=(139, 92, 246, 255))
        if sz >= 48:
            try:
                font = ImageFont.truetype('arial.ttf', int(sz * 0.32))
            except Exception:
                font = ImageFont.load_default()
            draw.text((sz // 2, sz // 2), 'SB', fill=(255, 255, 255, 255),
                      font=font, anchor='mm')
        img.save(path)
    else:
        # Fallback pure-python
        data = generate_icon_png(sz)
        with open(path, 'wb') as f:
            f.write(data)

    print(f'  [✓] {path} ({sz}x{sz})')

print('\nDone! Load the extension in Chrome:')
print('  chrome://extensions → Developer Mode → Load unpacked → select this folder')

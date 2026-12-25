#!/usr/bin/env python3
"""
generate_icons.py — Generates crisp Mecha-Shark app & tray icons for Tauri v2
from `assets/raw/base_rgba.png` (head & dorsal fin close-up badge).
"""

import os
from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BASE_RGBA = os.path.join(ROOT, "assets", "characters", "mecha_shark", "raw", "base_rgba.png")
ICONS_DIR = os.path.join(ROOT, "src-tauri", "icons")


def make_square_icon(size: int = 512) -> Image.Image:
    base = Image.open(BASE_RGBA).convert("RGBA")
    # Crop tightly around the shark head & dorsal fin: (620, 35, 1132, 547) -> 512x512
    crop = base.crop((616, 32, 1136, 552))

    # Create a sleek dark rounded-circle badge so the silver/cyan mecha-shark pops on both light & dark taskbars
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(canvas)
    pad = int(size * 0.04)
    draw.ellipse(
        (pad, pad, size - pad, size - pad),
        fill=(14, 21, 32, 245),
        outline=(44, 230, 255, 220),
        width=max(2, size // 28),
    )

    # Fit cropped head cleanly inside the badge with slight circular clip
    inner = int(size * 0.88)
    head_resized = crop.resize((inner, inner), Image.LANCZOS)
    mask = Image.new("L", (size, size), 0)
    mdraw = ImageDraw.Draw(mask)
    inner_pad = pad + max(2, size // 28)
    mdraw.ellipse((inner_pad, inner_pad, size - inner_pad, size - inner_pad), fill=255)

    layer = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    offset = (size - inner) // 2
    layer.paste(head_resized, (offset, offset + int(size * 0.03)), head_resized)
    clipped = Image.composite(layer, Image.new("RGBA", (size, size), (0, 0, 0, 0)), mask)
    canvas = Image.alpha_composite(canvas, clipped)
    return canvas


def main():
    os.makedirs(ICONS_DIR, exist_ok=True)
    master = make_square_icon(512)

    tray_32 = master.resize((32, 32), Image.LANCZOS).convert("RGBA")
    tray_32.save(os.path.join(ICONS_DIR, "32x32.png"))
    with open(os.path.join(ICONS_DIR, "tray_32x32.rgba"), "wb") as rf:
        rf.write(tray_32.tobytes())
    master.resize((128, 128), Image.LANCZOS).save(os.path.join(ICONS_DIR, "128x128.png"))
    master.resize((256, 256), Image.LANCZOS).save(os.path.join(ICONS_DIR, "128x128@2x.png"))
    master.save(os.path.join(ICONS_DIR, "icon.png"))
    master.save(
        os.path.join(ICONS_DIR, "icon.ico"),
        format="ICO",
        sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
    )
    print(f"[icons] Generated Tauri v2 icons in {ICONS_DIR}")


if __name__ == "__main__":
    main()

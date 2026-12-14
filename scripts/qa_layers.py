#!/usr/bin/env python3
"""
qa_layers.py — Automated QA & composite alignment verifier for `assets/layers/`.

Checks:
  1. All expected layers exist and match exact 1752x2336 RGBA dimensions.
  2. Stray low-alpha noise pixel count (0 < a < 20) and non-zero RGB in alpha==0 pixels.
  3. White halo fringe suspicion along semi-transparent edge pixels.
  4. Renders side-by-side comparison (`assets/qa_preview/qa_composite.png`) of:
     [master base_rgba] vs [assembled 17 layers (open eyes)] vs [assembled (blinking)] vs [head zoom].
"""

import os
import sys
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW_DIR = os.path.join(ROOT, "assets", "raw")
LAYERS_DIR = os.path.join(ROOT, "assets", "layers")
QA_DIR = os.path.join(ROOT, "assets", "qa_preview")

EXPECTED_W = 1752
EXPECTED_H = 2336

# Back-to-front Z-order (open eyes)
Z_ORDER = [
    "tail_back",
    "legs_base",
    "torso_base",
    "arm_left",
    "arm_right",
    "neck_collar",
    "dorsal_fin",
    "mouth_inner",
    "jaw_lower",
    "eye_sclera_l",
    "eye_sclera_r",
    "eye_iris_l",
    "eye_iris_r",
    "head_base",
    "eyelid_l",
    "eyelid_r",
    "brow_l",
    "brow_r",
]


def tint_image(im: Image.Image, rgb=(44, 230, 255)) -> Image.Image:
    """Preview multiply-tint of grayscale iris layer."""
    r, g, b, a = im.split()
    tr, tg, tb = rgb
    r = r.point(lambda v: (v * tr) // 255)
    g = g.point(lambda v: (v * tg) // 255)
    b = b.point(lambda v: (v * tb) // 255)
    return Image.merge("RGBA", (r, g, b, a))


def main():
    os.makedirs(QA_DIR, exist_ok=True)
    ok = True
    loaded = {}

    print(f"{'Layer':16s} {'Size':10s} {'KB':7s} {'BBox (x0,y0,x1,y1)':24s} {'Noise':6s} {'ZeroRGB':8s} {'Halo':6s}")
    print("-" * 86)

    for name in Z_ORDER:
        p = os.path.join(LAYERS_DIR, f"{name}.png")
        if not os.path.exists(p):
            print(f"[FAIL] Missing layer: {p}")
            ok = False
            continue
        im = Image.open(p)
        kb = os.path.getsize(p) / 1024.0
        if im.size != (EXPECTED_W, EXPECTED_H) or im.mode != "RGBA":
            print(f"[FAIL] {name}: expected {EXPECTED_W}x{EXPECTED_H} RGBA, got {im.size} {im.mode}")
            ok = False
        loaded[name] = im.convert("RGBA")

        px = loaded[name].load()
        a = loaded[name].getchannel("A")
        bb = a.getbbox()
        hist = a.histogram()
        noise = sum(hist[1:20])

        # Check non-zero RGB in alpha==0 (sampled) and white halo in edge pixels
        nonzero_rgb = 0
        white_halo = 0
        for y in range(0, EXPECTED_H, 4):
            for x in range(0, EXPECTED_W, 4):
                r, g, b, av = px[x, y]
                if av == 0 and (r or g or b):
                    nonzero_rgb += 1
        if bb:
            x0, y0, x1, y1 = bb
            for y in range(y0, y1):
                for x in range(x0, x1):
                    r, g, b, av = px[x, y]
                    if 20 <= av <= 180 and r > 235 and g > 235 and b > 235:
                        white_halo += 1

        print(f"{name:16s} {im.size[0]}x{im.size[1]:<4d} {kb:7.1f} {str(bb):24s} {noise:6d} {nonzero_rgb:8d} {white_halo:6d}")

    if not ok:
        sys.exit(1)

    # Composite open eyes (skip eyelids) and blinking (include eyelids)
    def compose(include_eyelids=False):
        c = Image.new("RGBA", (EXPECTED_W, EXPECTED_H), (235, 238, 242, 255))
        for name in Z_ORDER:
            if not include_eyelids and name in ("eyelid_l", "eyelid_r"):
                continue
            layer = loaded[name]
            if name in ("eye_iris_l", "eye_iris_r"):
                layer = tint_image(layer, (44, 230, 255))
            c = Image.alpha_composite(c, layer)
        return c

    comp_open = compose(include_eyelids=False)
    comp_blink = compose(include_eyelids=True)

    base_bg = Image.new("RGBA", (EXPECTED_W, EXPECTED_H), (235, 238, 242, 255))
    base_rgba = Image.open(os.path.join(RAW_DIR, "base_rgba.png")).convert("RGBA")
    base_view = Image.alpha_composite(base_bg, base_rgba)

    # Full side-by-side (scaled 0.35x)
    sc = 0.35
    tw, th = int(EXPECTED_W * sc), int(EXPECTED_H * sc)
    sheet = Image.new("RGBA", (tw * 3, th), (255, 255, 255, 255))
    sheet.paste(base_view.resize((tw, th), Image.LANCZOS), (0, 0))
    sheet.paste(comp_open.resize((tw, th), Image.LANCZOS), (tw, 0))
    sheet.paste(comp_blink.resize((tw, th), Image.LANCZOS), (tw * 2, 0))
    out_full = os.path.join(QA_DIR, "qa_composite.png")
    sheet.save(out_full, optimize=True)

    # Zoomed head + shoulder + hip inspection sheet
    head_zoom = Image.new("RGBA", (650 * 3, 600), (255, 255, 255, 255))
    head_zoom.paste(base_view.crop((550, 0, 1200, 600)), (0, 0))
    head_zoom.paste(comp_open.crop((550, 0, 1200, 600)), (650, 0))
    head_zoom.paste(comp_blink.crop((550, 0, 1200, 600)), (1300, 0))
    out_head = os.path.join(QA_DIR, "qa_head_zoom.png")
    head_zoom.save(out_head, optimize=True)

    print(f"\n[QA PASS] Saved previews:\n  - {out_full}\n  - {out_head}")


if __name__ == "__main__":
    main()

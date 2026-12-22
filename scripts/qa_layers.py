#!/usr/bin/env python3
"""
qa_layers.py — Automated QA & composite alignment verifier for character layer sets.

Checks:
  1. All manifest layers exist and match exact canonical RGBA dimensions.
  2. Stray low-alpha noise pixel count (0 < a < 20) and non-zero RGB in alpha==0 pixels.
  3. White halo fringe suspicion along semi-transparent edge pixels.
  4. Renders side-by-side comparison (`assets/qa_preview/qa_composite[_<char>].png`) of:
     [master base_rgba] vs [assembled open eyes] vs [assembled blinking] vs [head zoom].
"""

import argparse
import json
import os
import sys
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
QA_DIR = os.path.join(ROOT, "assets", "qa_preview")


def tint_image(im: Image.Image, rgb=(44, 230, 255)) -> Image.Image:
    """Preview multiply-tint of grayscale iris layer."""
    r, g, b, a = im.split()
    tr, tg, tb = rgb
    r = r.point(lambda v: (v * tr) // 255)
    g = g.point(lambda v: (v * tg) // 255)
    b = b.point(lambda v: (v * tb) // 255)
    return Image.merge("RGBA", (r, g, b, a))


def clip_by_mask(layer: Image.Image, mask_im: Image.Image) -> Image.Image:
    """Apply alpha clipping mask matching WebGL2 uInvMaskMat behavior at rest."""
    out = layer.copy()
    la = out.getchannel("A")
    ma = mask_im.getchannel("A")
    lp = la.load()
    mp = ma.load()
    bb = la.getbbox()
    if bb:
        x0, y0, x1, y1 = bb
        for y in range(y0, y1):
            for x in range(x0, x1):
                av = lp[x, y]
                if av > 0:
                    lp[x, y] = (av * mp[x, y]) // 255
    out.putalpha(la)
    return out


def resolve_character_paths(char_id: str | None):
    cid = char_id or "mecha_shark"
    char_dir = os.path.join(ROOT, "assets", "characters", cid)
    manifest_path = os.path.join(char_dir, "manifest.json")
    if not os.path.isfile(manifest_path) and cid == "mecha_shark":
        char_dir = os.path.join(ROOT, "assets")
        manifest_path = os.path.join(char_dir, "manifest.json")
    suffix = "" if cid == "mecha_shark" else f"_{cid}"
    return char_dir, manifest_path, suffix


def verify_character(char_id: str | None) -> bool:
    char_dir, manifest_path, suffix = resolve_character_paths(char_id)
    if not os.path.isfile(manifest_path):
        print(f"[FAIL] Manifest not found: {manifest_path}")
        return False

    with open(manifest_path, "r", encoding="utf-8") as f:
        manifest = json.load(f)

    expected_w = int(manifest["canvas"]["width"])
    expected_h = int(manifest["canvas"]["height"])
    layers = sorted(manifest["layers"], key=lambda l: l["z"])
    idle_eye = manifest.get("states", {}).get("idle", {}).get("eyeColor", [1.0, 1.0, 1.0])
    tint_rgb = tuple(max(0, min(255, int(round(c * 255)))) for c in idle_eye)

    os.makedirs(QA_DIR, exist_ok=True)
    ok = True
    loaded = {}

    label = manifest.get("character", char_id or "mecha_shark")
    print(f"\n=== Layer QA: {label} ({expected_w}x{expected_h}, {len(layers)} layers) ===")
    print(f"{'Layer':16s} {'Size':10s} {'KB':7s} {'BBox (x0,y0,x1,y1)':24s} {'Noise':6s} {'ZeroRGB':8s} {'Halo':6s}")
    print("-" * 86)

    for layer_def in layers:
        name = layer_def["id"]
        p = os.path.join(char_dir, layer_def["file"])
        if not os.path.exists(p):
            print(f"[FAIL] Missing layer: {p}")
            ok = False
            continue
        im = Image.open(p)
        kb = os.path.getsize(p) / 1024.0
        if im.size != (expected_w, expected_h) or im.mode != "RGBA":
            print(f"[FAIL] {name}: expected {expected_w}x{expected_h} RGBA, got {im.size} {im.mode}")
            ok = False
        loaded[name] = im.convert("RGBA")

        px = loaded[name].load()
        a = loaded[name].getchannel("A")
        bb = a.getbbox()
        hist = a.histogram()
        noise = sum(hist[1:20])

        nonzero_rgb = 0
        white_halo = 0
        for y in range(0, expected_h, 4):
            for x in range(0, expected_w, 4):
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
        return False

    # Composite in true manifest Z-order (eyelids z=98,99 behind head_base z=100, clipped to eye_sclera)
    def compose(include_eyelids=False):
        c = Image.new("RGBA", (expected_w, expected_h), (235, 238, 242, 255))
        for layer_def in layers:
            name = layer_def["id"]
            if not include_eyelids and name in ("eyelid_l", "eyelid_r"):
                continue
            layer = loaded[name]
            if layer_def.get("emissive") and tint_rgb != (255, 255, 255):
                layer = tint_image(layer, tint_rgb)
            clip_id = layer_def.get("clipMask")
            if clip_id and clip_id in loaded:
                layer = clip_by_mask(layer, loaded[clip_id])
            c = Image.alpha_composite(c, layer)
        return c

    comp_open = compose(include_eyelids=False)
    comp_blink = compose(include_eyelids=True)

    base_bg = Image.new("RGBA", (expected_w, expected_h), (235, 238, 242, 255))
    base_rgba_path = os.path.join(char_dir, "raw", "base_rgba.png")
    if os.path.isfile(base_rgba_path):
        base_rgba = Image.open(base_rgba_path).convert("RGBA")
        if base_rgba.size != (expected_w, expected_h):
            base_rgba = base_rgba.resize((expected_w, expected_h), Image.LANCZOS)
        base_view = Image.alpha_composite(base_bg, base_rgba)
    else:
        base_view = comp_open

    sc = 0.35
    tw, th = int(expected_w * sc), int(expected_h * sc)
    sheet = Image.new("RGBA", (tw * 3, th), (255, 255, 255, 255))
    sheet.paste(base_view.resize((tw, th), Image.LANCZOS), (0, 0))
    sheet.paste(comp_open.resize((tw, th), Image.LANCZOS), (tw, 0))
    sheet.paste(comp_blink.resize((tw, th), Image.LANCZOS), (tw * 2, 0))
    out_full = os.path.join(QA_DIR, f"qa_composite{suffix}.png")
    sheet.save(out_full, optimize=True)

    # Head zoom centered around head_base
    head_bb = loaded["head_base"].getchannel("A").getbbox() if "head_base" in loaded else (550, 0, 1200, 600)
    hcx = (head_bb[0] + head_bb[2]) // 2
    hx0 = max(0, min(expected_w - 650, hcx - 325))
    hy0 = max(0, head_bb[1] - 110)
    hy1 = min(expected_h, hy0 + 600)
    zh = hy1 - hy0
    head_zoom = Image.new("RGBA", (650 * 3, zh), (255, 255, 255, 255))
    head_zoom.paste(base_view.crop((hx0, hy0, hx0 + 650, hy1)), (0, 0))
    head_zoom.paste(comp_open.crop((hx0, hy0, hx0 + 650, hy1)), (650, 0))
    head_zoom.paste(comp_blink.crop((hx0, hy0, hx0 + 650, hy1)), (1300, 0))
    out_head = os.path.join(QA_DIR, f"qa_head_zoom{suffix}.png")
    head_zoom.save(out_head, optimize=True)

    print(f"[QA PASS] Saved previews:\n  - {out_full}\n  - {out_head}")
    return True


def main():
    parser = argparse.ArgumentParser(description="Verify character RGBA layer integrity & alignment.")
    parser.add_argument("--character", default="all", help="Character id (e.g. mecha_shark, quasar, or all)")
    args = parser.parse_args()

    if args.character == "all":
        reg_path = os.path.join(ROOT, "assets", "characters", "registry.json")
        if os.path.isfile(reg_path):
            with open(reg_path, "r", encoding="utf-8") as f:
                reg = json.load(f)
            char_ids = [c["id"] for c in reg.get("characters", [])]
        else:
            char_ids = ["mecha_shark"]
    else:
        char_ids = [args.character]

    all_ok = True
    for cid in char_ids:
        if not verify_character(cid):
            all_ok = False
    if not all_ok:
        sys.exit(1)


if __name__ == "__main__":
    main()

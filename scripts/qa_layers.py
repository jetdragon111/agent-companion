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
from PIL import Image, ImageChops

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
    out.putalpha(ImageChops.multiply(layer.getchannel("A"), mask_im.getchannel("A")))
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
    loaded_internal = {}

    label = manifest.get("character", char_id or "mecha_shark")
    print(f"\n=== Layer QA: {label} ({expected_w}x{expected_h}, {len(layers)} layers) ===")
    print(f"{'Layer':22s} {'Size':10s} {'KB':7s} {'BBox (x0,y0,x1,y1)':24s} {'Noise':6s} {'ZeroRGB':8s} {'Halo':6s}")
    print("-" * 92)

    def check_rgba_file(tag: str, file_path: str, exact_canvas: bool = True):
        nonlocal ok
        if not os.path.exists(file_path):
            print(f"[FAIL] Missing layer: {file_path}")
            ok = False
            return None
        with Image.open(file_path) as im:
            kb = os.path.getsize(file_path) / 1024.0
            im_size = im.size
            if exact_canvas and (im_size != (expected_w, expected_h) or im.mode != "RGBA"):
                print(f"[FAIL] {tag}: expected {expected_w}x{expected_h} RGBA, got {im_size} {im.mode}")
                ok = False
            elif not exact_canvas and im.mode != "RGBA":
                print(f"[FAIL] {tag}: expected RGBA, got {im.mode}")
                ok = False
            rgba = im.convert("RGBA")

        r, g, b, a = rgba.split()
        bb = a.getbbox()
        hist = a.histogram()
        noise = sum(hist[1:20])

        # Exact 100%-pixel checks via Pillow C ops (replaces 1/16 step=4 sampling & slow Python loops)
        max_rgb = ImageChops.lighter(r, ImageChops.lighter(g, b))
        zero_a = a.point(lambda v: 255 if v == 0 else 0)
        nonzero_rgb = sum(ImageChops.darker(max_rgb, zero_a).histogram()[1:])

        min_rgb = ImageChops.darker(r, ImageChops.darker(g, b))
        bright = min_rgb.point(lambda v: 255 if v > 235 else 0)
        edge_a = a.point(lambda v: 255 if 20 <= v <= 180 else 0)
        white_halo = ImageChops.darker(bright, edge_a).histogram()[255]

        print(f"{tag:22s} {im_size[0]}x{im_size[1]:<4d} {kb:7.1f} {str(bb):24s} {noise:6d} {nonzero_rgb:8d} {white_halo:6d}")
        return rgba

    for layer_def in layers:
        name = layer_def["id"]
        rgba = check_rgba_file(name, os.path.join(char_dir, layer_def["file"]))
        if rgba is not None:
            loaded[name] = rgba

    internal_defs = [l for l in layers if l.get("internalFile")]
    if internal_defs:
        print(f"--- Internal Anatomy Layers ({len(internal_defs)}) ---")
        for layer_def in internal_defs:
            name = layer_def["id"]
            rgba = check_rgba_file(f"{name}_int", os.path.join(char_dir, layer_def["internalFile"]))
            if rgba is not None:
                loaded_internal[name] = rgba

    pose_entries = []
    pose_internal_entries = []
    for layer_def in layers:
        for pose_name, pose_spec in (layer_def.get("poses") or {}).items():
            if pose_spec and pose_spec.get("file"):
                pose_entries.append((layer_def["id"], pose_name, pose_spec["file"]))
            if pose_spec and pose_spec.get("internalFile"):
                pose_internal_entries.append((layer_def["id"], pose_name, pose_spec["internalFile"]))
    loaded_poses = {}
    if pose_entries:
        print(f"--- Alternate Pose Layers ({len(pose_entries)}) ---")
        for layer_id, pose_name, rel_file in pose_entries:
            rgba = check_rgba_file(f"{layer_id}:{pose_name}", os.path.join(char_dir, rel_file))
            if rgba is not None:
                loaded_poses[(layer_id, pose_name)] = rgba
    loaded_pose_internals = {}
    if pose_internal_entries:
        print(f"--- Alternate Pose Internal Layers ({len(pose_internal_entries)}) ---")
        for layer_id, pose_name, rel_file in pose_internal_entries:
            rgba = check_rgba_file(f"{layer_id}:{pose_name}_i", os.path.join(char_dir, rel_file))
            if rgba is not None:
                loaded_pose_internals[(layer_id, pose_name)] = rgba

    dangling_assets = manifest.get("rigConfig", {}).get("destruction", {}).get("danglingAssets") or {}
    if dangling_assets:
        print(f"--- Dangling Wire/Hose Assets ({len(dangling_assets)}) ---")
        for aid, dspec in dangling_assets.items():
            if dspec and dspec.get("file"):
                check_rgba_file(f"dangling:{aid}", os.path.join(char_dir, dspec["file"]), exact_canvas=False)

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
        with Image.open(base_rgba_path) as raw_im:
            base_rgba = raw_im.convert("RGBA")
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
    head_bb = (
        loaded["head_base"].getchannel("A").getbbox() if "head_base" in loaded else None
    ) or (550, 0, 1200, 600)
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

    extra_msg = ""
    if loaded_internal:
        comp_int = Image.new("RGBA", (expected_w, expected_h), (235, 238, 242, 255))
        for layer_def in layers:
            name = layer_def["id"]
            if name in ("eyelid_l", "eyelid_r"):
                continue
            layer = loaded_internal.get(name, loaded[name])
            if layer_def.get("emissive") and tint_rgb != (255, 255, 255):
                layer = tint_image(layer, tint_rgb)
            clip_id = layer_def.get("clipMask")
            if clip_id and clip_id in loaded:
                layer = clip_by_mask(layer, loaded[clip_id])
            comp_int = Image.alpha_composite(comp_int, layer)
        out_int = os.path.join(QA_DIR, f"qa_internal{suffix}.png")
        comp_int.resize((tw, th), Image.LANCZOS).save(out_int, optimize=True)
        extra_msg += f"\n  - {out_int}"

    if loaded_poses:
        pose_names = sorted({pn for (_, pn) in loaded_poses.keys()})
        guard_sheet = Image.new("RGBA", (tw * len(pose_names), th), (255, 255, 255, 255))
        for idx, pn in enumerate(pose_names):
            c = Image.new("RGBA", (expected_w, expected_h), (235, 238, 242, 255))
            top_poses = []
            for layer_def in layers:
                name = layer_def["id"]
                if name in ("eyelid_l", "eyelid_r"):
                    continue
                if (name, pn) in loaded_poses:
                    top_poses.append(loaded_poses[(name, pn)])
                    continue
                layer = loaded[name]
                if layer_def.get("emissive") and tint_rgb != (255, 255, 255):
                    layer = tint_image(layer, tint_rgb)
                clip_id = layer_def.get("clipMask")
                if clip_id and clip_id in loaded:
                    layer = clip_by_mask(layer, loaded[clip_id])
                c = Image.alpha_composite(c, layer)
            for p_im in top_poses:
                c = Image.alpha_composite(c, p_im)
            guard_sheet.paste(c.resize((tw, th), Image.LANCZOS), (idx * tw, 0))
        out_guards = os.path.join(QA_DIR, f"qa_guards{suffix}.png")
        guard_sheet.save(out_guards, optimize=True)
        extra_msg += f"\n  - {out_guards}"

    if loaded_pose_internals:
        pose_names = sorted({pn for (_, pn) in loaded_pose_internals.keys()})
        guard_int_sheet = Image.new("RGBA", (tw * len(pose_names), th), (255, 255, 255, 255))
        for idx, pn in enumerate(pose_names):
            c = Image.new("RGBA", (expected_w, expected_h), (235, 238, 242, 255))
            top_poses = []
            for layer_def in layers:
                name = layer_def["id"]
                if name in ("eyelid_l", "eyelid_r"):
                    continue
                if (name, pn) in loaded_pose_internals:
                    top_poses.append(loaded_pose_internals[(name, pn)])
                    continue
                layer = loaded[name]
                if layer_def.get("emissive") and tint_rgb != (255, 255, 255):
                    layer = tint_image(layer, tint_rgb)
                clip_id = layer_def.get("clipMask")
                if clip_id and clip_id in loaded:
                    layer = clip_by_mask(layer, loaded[clip_id])
                c = Image.alpha_composite(c, layer)
            for p_im in top_poses:
                c = Image.alpha_composite(c, p_im)
            guard_int_sheet.paste(c.resize((tw, th), Image.LANCZOS), (idx * tw, 0))
        out_guards_int = os.path.join(QA_DIR, f"qa_guards_internal{suffix}.png")
        guard_int_sheet.save(out_guards_int, optimize=True)
        extra_msg += f"\n  - {out_guards_int}"

    print(f"[QA PASS] Saved previews:\n  - {out_full}\n  - {out_head}{extra_msg}")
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

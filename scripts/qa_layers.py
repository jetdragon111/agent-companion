#!/usr/bin/env python3
"""
qa_layers.py — Automated QA & composite alignment verifier for character layer sets.

Checks:
  1. All manifest layers exist and match exact canonical RGBA dimensions.
  2. Stray low-alpha noise pixel count (0 < a < 20) and non-zero RGB in alpha==0 pixels.
  3. White halo fringe suspicion along semi-transparent edge pixels.
  4. Quantitative silhouette IoU vs master `raw/base_rgba.png`, missing-surface / overhang pixel counts,
     and per-pixel layer overlap depth (`assets/qa_preview/qa_diagnostics[_<char>].png`).
  5. Renders side-by-side comparison (`assets/qa_preview/qa_composite[_<char>].png`) of:
     [master base_rgba] vs [assembled open eyes] vs [assembled blinking] vs [head zoom].
"""

import argparse
import json
import os
import sys
from PIL import Image, ImageChops, ImageDraw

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
    suffix = "" if cid == "mecha_shark" else f"_{cid}"
    return char_dir, manifest_path, suffix


def verify_character(char_id: str | None, min_iou: float = 0.0) -> bool:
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
    def compose(include_eyelids=False, bg_color=(235, 238, 242, 255)):
        c = Image.new("RGBA", (expected_w, expected_h), bg_color)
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

    comp_open_rgba = compose(include_eyelids=False, bg_color=(0, 0, 0, 0))
    comp_open = Image.alpha_composite(
        Image.new("RGBA", (expected_w, expected_h), (235, 238, 242, 255)),
        comp_open_rgba,
    )
    comp_blink = compose(include_eyelids=True)

    base_bg = Image.new("RGBA", (expected_w, expected_h), (235, 238, 242, 255))
    base_rgba_path = os.path.join(char_dir, "raw", "base_rgba.png")
    base_rgba = None
    if os.path.isfile(base_rgba_path):
        with Image.open(base_rgba_path) as raw_im:
            base_rgba = raw_im.convert("RGBA")
        if base_rgba.size != (expected_w, expected_h):
            base_rgba = base_rgba.resize((expected_w, expected_h), Image.LANCZOS)
        base_view = Image.alpha_composite(base_bg, base_rgba)
    else:
        base_view = comp_open

    # Quantitative silhouette IoU, missing-surface/overhang diff & layer overlap depth map
    overlap_count = Image.new("L", (expected_w, expected_h), 0)
    for layer_def in layers:
        name = layer_def["id"]
        if name in ("eyelid_l", "eyelid_r"):
            continue
        layer = loaded[name]
        clip_id = layer_def.get("clipMask")
        if clip_id and clip_id in loaded:
            layer = clip_by_mask(layer, loaded[clip_id])
        opaque_bit = layer.getchannel("A").point(lambda v: 1 if v >= 128 else 0)
        overlap_count = ImageChops.add(overlap_count, opaque_bit)

    ov_hist = overlap_count.histogram()
    covered_px = sum(ov_hist[1:])
    ov2_px = sum(ov_hist[2:])
    ov3_px = sum(ov_hist[3:])
    max_depth = max((i for i, c in enumerate(ov_hist) if c > 0), default=0)
    ov2_pct = (ov2_px * 100.0 / covered_px) if covered_px else 0.0
    ov3_pct = (ov3_px * 100.0 / covered_px) if covered_px else 0.0

    # Colorize overlap depth heatmap (0: slate, 1: cool gray, 2: amber, 3: orange, 4+: magenta)
    lut_r = [24, 138, 235, 240] + [225] * 252
    lut_g = [28, 148, 182, 108] + [45] * 252
    lut_b = [34, 162, 52, 40] + [110] * 252
    overlap_rgb = Image.merge(
        "RGB",
        (overlap_count.point(lut_r), overlap_count.point(lut_g), overlap_count.point(lut_b)),
    ).convert("RGBA")

    iou_pct = None
    missing_px = 0
    extra_px = 0
    diff_view = Image.new("RGBA", (expected_w, expected_h), (24, 28, 34, 255))
    if base_rgba is not None:
        base_mask = base_rgba.getchannel("A").point(lambda v: 255 if v >= 128 else 0)
        comp_mask = comp_open_rgba.getchannel("A").point(lambda v: 255 if v >= 128 else 0)
        inter_mask = ImageChops.darker(base_mask, comp_mask)
        union_mask = ImageChops.lighter(base_mask, comp_mask)
        missing_mask = ImageChops.subtract(base_mask, comp_mask)
        extra_mask = ImageChops.subtract(comp_mask, base_mask)

        inter_px = inter_mask.histogram()[255]
        union_px = union_mask.histogram()[255]
        base_px = base_mask.histogram()[255]
        missing_px = missing_mask.histogram()[255]
        extra_px = extra_mask.histogram()[255]
        iou_pct = (inter_px * 100.0 / union_px) if union_px else 100.0
        missing_pct = (missing_px * 100.0 / base_px) if base_px else 0.0
        extra_pct = (extra_px * 100.0 / base_px) if base_px else 0.0

        # Build silhouette diff image: matched (muted green-gray), missing (red), extra (cyan)
        diff_view.paste((92, 118, 106, 255), (0, 0), inter_mask)
        diff_view.paste((235, 55, 65, 255), (0, 0), missing_mask)
        diff_view.paste((40, 190, 235, 255), (0, 0), extra_mask)

        print(
            f"[Silhouette QA] IoU={iou_pct:.2f}% | "
            f"Missing={missing_px} px ({missing_pct:.2f}%) | "
            f"Extra={extra_px} px ({extra_pct:.2f}%) | "
            f"Overlap>=2={ov2_pct:.1f}% | Overlap>=3={ov3_pct:.1f}% | MaxDepth={max_depth}"
        )
        if min_iou > 0.0 and iou_pct < min_iou:
            print(f"[FAIL] {label}: Silhouette IoU {iou_pct:.2f}% < threshold {min_iou:.2f}%")
            ok = False
        elif iou_pct < 98.0:
            print(f"[WARN] {label}: Silhouette IoU {iou_pct:.2f}% (< 98.0%; check qa_diagnostics{suffix}.png for master base_rgba shadow/bg diffs or gaps)")
    else:
        print(
            f"[Silhouette QA] (no raw/base_rgba.png) | "
            f"Overlap>=2={ov2_pct:.1f}% | Overlap>=3={ov3_pct:.1f}% | MaxDepth={max_depth}"
        )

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

    # Diagnostics sheet: [Silhouette Diff] | [Overlap Depth Heatmap] | [Head-Zoom Diff]
    diag_hdr = 28
    diag_sheet = Image.new("RGBA", (tw * 3, th + diag_hdr), (20, 24, 30, 255))
    diag_sheet.paste(diff_view.resize((tw, th), Image.NEAREST), (0, diag_hdr))
    diag_sheet.paste(overlap_rgb.resize((tw, th), Image.NEAREST), (tw, diag_hdr))
    head_diff_crop = diff_view.crop((hx0, hy0, hx0 + 650, hy1))
    scale_hd = min(tw / 650.0, th / float(zh))
    hd_w, hd_h = int(650 * scale_hd), int(zh * scale_hd)
    diag_sheet.paste(
        head_diff_crop.resize((hd_w, hd_h), Image.NEAREST),
        (tw * 2 + (tw - hd_w) // 2, diag_hdr + (th - hd_h) // 2),
    )
    draw = ImageDraw.Draw(diag_sheet)
    iou_lbl = f"IoU {iou_pct:.2f}% | Red=Missing Cyan=Extra" if iou_pct is not None else "No base_rgba.png"
    draw.text((10, 7), f"1. Silhouette Diff ({iou_lbl})", fill=(230, 235, 242, 255))
    draw.text((tw + 10, 7), f"2. Overlap Depth (2+= {ov2_pct:.1f}%, 3+= {ov3_pct:.1f}%, Max={max_depth})", fill=(230, 235, 242, 255))
    draw.text((tw * 2 + 10, 7), "3. Head-Zoom Silhouette Diff", fill=(230, 235, 242, 255))
    out_diag = os.path.join(QA_DIR, f"qa_diagnostics{suffix}.png")
    diag_sheet.save(out_diag, optimize=True)

    extra_msg = f"\n  - {out_diag}"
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

    if not ok:
        print(f"[QA FAIL] Saved diagnostic previews:\n  - {out_full}\n  - {out_head}{extra_msg}")
        return False

    print(f"[QA PASS] Saved previews:\n  - {out_full}\n  - {out_head}{extra_msg}")
    return True


def main():
    parser = argparse.ArgumentParser(description="Verify character RGBA layer integrity & alignment.")
    parser.add_argument("--character", default="all", help="Character id (e.g. mecha_shark, quasar, or all)")
    parser.add_argument(
        "--min-iou",
        type=float,
        default=90.0,
        help="Minimum silhouette IoU percentage vs raw/base_rgba.png (0 to disable, default: 90.0)",
    )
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
        if not verify_character(cid, min_iou=args.min_iou):
            all_ok = False
    if not all_ok:
        sys.exit(1)


if __name__ == "__main__":
    main()

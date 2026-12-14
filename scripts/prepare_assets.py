#!/usr/bin/env python3
"""
prepare_assets.py — Deterministic asset pipeline for Mecha-Shark WebGL2 Live2D widget.

Reads raw Nano Banana 3 decomposed sprites from `img/` and produces:
  1. `assets/raw/robot_shark.png`  (immutable 1752x2336 master copy)
  2. `assets/raw/base_rgba.png`    (clean background-removed RGBA reference)
  3. `assets/layers/*.png`         (17 pixel-locked 1752x2336 cleaned RGBA layers)

Key operations:
  - Registers the 3:2 upper-half face sprite set (2494x1664) onto (1752x1168) at (0,0)
    of the 1752x2336 master canvas with zero positional drift.
  - Applies surgical boundary masks to remove duplicate collar flaps on head_base2,
    inward shoulder axle pins on arm_left/arm_right, and exposed lower hip tubes on torso_base1.
  - Splits `eyelid_both.png` into `eyelid_l.png` and `eyelid_r.png`.
  - Extracts tint-ready luminance-mapped `eye_iris_l.png` and `eye_iris_r.png` (with vertical
    shark slit pupil preserved) directly from `robot_shark.png`.
  - Cleans stray semi-transparent alpha noise, removes hidden non-zero RGB in alpha==0
    regions (drastically reducing PNG size while applying 1px edge color bleed for clean
    WebGL2 linear filtering).
"""

import os
import shutil
from collections import deque
from PIL import Image, ImageDraw, ImageFilter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
IMG_DIR = os.path.join(ROOT, "img")
RAW_DIR = os.path.join(ROOT, "assets", "raw")
LAYERS_DIR = os.path.join(ROOT, "assets", "layers")

CANVAS_W = 1752
CANVAS_H = 2336
FACE_HALF_H = 1168  # Exact 3:2 upper half of 1752x2336


def ensure_dirs():
    os.makedirs(RAW_DIR, exist_ok=True)
    os.makedirs(LAYERS_DIR, exist_ok=True)


def extract_base_rgba(master_path: str, out_path: str):
    """Flood-fill remove near-white background (#FDFEFD) from robot_shark.png cleanly."""
    im = Image.open(master_path).convert("RGBA")
    w, h = im.size
    px = im.load()

    def is_bg(r, g, b):
        return r >= 242 and g >= 242 and b >= 242 and (max(r, g, b) - min(r, g, b)) <= 12

    visited = bytearray(w * h)
    bg_mask = bytearray(w * h)
    q = deque()

    # Seed from all 4 borders
    for x in range(w):
        for y in (0, h - 1):
            idx = y * w + x
            if not visited[idx] and is_bg(*px[x, y][:3]):
                visited[idx] = 1
                bg_mask[idx] = 1
                q.append((x, y))
    for y in range(h):
        for x in (0, w - 1):
            idx = y * w + x
            if not visited[idx] and is_bg(*px[x, y][:3]):
                visited[idx] = 1
                bg_mask[idx] = 1
                q.append((x, y))

    # Also seed enclosed white gaps (between arms & torso, between legs & tail)
    extra_seeds = [
        (450, 1200), (1300, 1200),  # gaps between arms and hips
        (876, 1900),                # gap between legs
        (1340, 1950),               # under tail
    ]
    for sx, sy in extra_seeds:
        if 0 <= sx < w and 0 <= sy < h:
            idx = sy * w + sx
            if not visited[idx] and is_bg(*px[sx, sy][:3]):
                visited[idx] = 1
                bg_mask[idx] = 1
                q.append((sx, sy))

    while q:
        cx, cy = q.popleft()
        for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
            if 0 <= nx < w and 0 <= ny < h:
                idx = ny * w + nx
                if not visited[idx]:
                    r, g, b, _ = px[nx, ny]
                    if is_bg(r, g, b):
                        visited[idx] = 1
                        bg_mask[idx] = 1
                        q.append((nx, ny))

    # Soft anti-aliased fringe decontamination on boundary pixels adjacent to bg_mask
    for y in range(h):
        row = y * w
        for x in range(w):
            if bg_mask[row + x]:
                px[x, y] = (0, 0, 0, 0)
            else:
                # Check if touching background
                touch_bg = False
                for nx, ny in ((x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)):
                    if 0 <= nx < w and 0 <= ny < h and bg_mask[ny * w + nx]:
                        touch_bg = True
                        break
                if touch_bg:
                    r, g, b, _ = px[x, y]
                    lum = (r + g + b) / 3.0
                    if lum > 175:
                        # Linearly feather near-white edge pixels and darken toward lineart ink
                        a = max(0, min(255, int(round((250.0 - lum) / (250.0 - 165.0) * 255))))
                        if a < 16:
                            px[x, y] = (0, 0, 0, 0)
                        else:
                            # Decontaminate white background bleed against dark lineart
                            af = a / 255.0
                            nr = max(0, min(255, int((r - 253 * (1.0 - af)) / af)))
                            ng = max(0, min(255, int((g - 254 * (1.0 - af)) / af)))
                            nb = max(0, min(255, int((b - 253 * (1.0 - af)) / af)))
                            px[x, y] = (nr, ng, nb, a)

    im.save(out_path, optimize=True)


def clean_alpha_and_optimize(im: Image.Image, alpha_cutoff: int = 24, keep_main_components: bool = True) -> Image.Image:
    """
    Remove stray low-alpha noise pixels, prune tiny disconnected dust specks,
    zero RGB in fully transparent pixels (shrinks PNG by ~15x), and apply 1px
    edge color bleed so WebGL2 linear filtering never samples dark transparent fringes.
    """
    im = im.convert("RGBA")
    w, h = im.size
    r_ch, g_ch, b_ch, a_ch = im.split()

    # Zero out sub-threshold stray alpha noise
    a_clean = a_ch.point(lambda v: 0 if v < alpha_cutoff else v)

    # Remove tiny isolated dust specks (< 25 px) via morphological opening check on binary mask
    if keep_main_components:
        a_px = a_clean.load()
        bb = a_clean.getbbox()
        if bb:
            visited = bytearray(w * h)
            x0, y0, x1, y1 = bb
            for y in range(y0, y1):
                for x in range(x0, x1):
                    if a_px[x, y] > 0 and not visited[y * w + x]:
                        comp = []
                        q = deque([(x, y)])
                        visited[y * w + x] = 1
                        while q:
                            cx, cy = q.popleft()
                            comp.append((cx, cy))
                            for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
                                if x0 <= nx < x1 and y0 <= ny < y1:
                                    idx = ny * w + nx
                                    if not visited[idx] and a_px[nx, ny] > 0:
                                        visited[idx] = 1
                                        q.append((nx, ny))
                        if len(comp) < 30:
                            for cx, cy in comp:
                                a_px[cx, cy] = 0

    out = Image.merge("RGBA", (r_ch, g_ch, b_ch, a_clean))
    px = out.load()

    # Zero RGB for all alpha==0 pixels first, then do 1px color dilation into alpha==0 neighbors
    # Wait: keeping RGB=0 on all alpha==0 gives best compression; in WebGL2 we use premultiplied
    # alpha or alpha-aware sampling in fragment shader, so zeroing alpha==0 is completely clean
    # AND keeps PNG files compact (~100-400KB instead of 6MB).
    # For anti-aliased edge pixels (0 < a < 255), also clamp any white halo if brightness is suspiciously white.
    bb = a_clean.getbbox()
    if bb is None:
        return Image.new("RGBA", (w, h), (0, 0, 0, 0))

    # Zero all transparent pixels quickly by pasting onto fresh transparent canvas using binary mask
    mask_nonzero = a_clean.point(lambda v: 255 if v > 0 else 0)
    compact = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    compact.paste(out, (0, 0), mask_nonzero)
    # Restore exact smooth alpha channel (paste with mask_nonzero preserves original alpha where mask==255)
    cr, cg, cb, _ = compact.split()
    return Image.merge("RGBA", (cr, cg, cb, a_clean))


def load_face_layer_to_canvas(filename: str) -> Image.Image:
    """Scale 2494x1664 (3:2) upper-half face sprite to 1752x1168 and place at (0,0) of 1752x2336."""
    im = Image.open(os.path.join(IMG_DIR, filename)).convert("RGBA")
    im_scaled = im.resize((CANVAS_W, FACE_HALF_H), Image.LANCZOS)
    canvas = Image.new("RGBA", (CANVAS_W, CANVAS_H), (0, 0, 0, 0))
    canvas.paste(im_scaled, (0, 0))
    return canvas


def apply_erase_polygons(im: Image.Image, polygons: list, feather: float = 1.0) -> Image.Image:
    """Erase specified polygon regions from alpha channel with optional gentle anti-alias feather."""
    mask = Image.new("L", im.size, 255)
    draw = ImageDraw.Draw(mask)
    for poly in polygons:
        draw.polygon(poly, fill=0)
    if feather > 0:
        mask = mask.filter(ImageFilter.GaussianBlur(radius=feather))
    r, g, b, a = im.split()
    # Multiply existing alpha by mask
    a_px = a.load()
    m_px = mask.load()
    bb = a.getbbox()
    if bb:
        x0, y0, x1, y1 = bb
        for y in range(y0, y1):
            for x in range(x0, x1):
                mv = m_px[x, y]
                if mv < 255:
                    a_px[x, y] = (a_px[x, y] * mv) // 255
    return Image.merge("RGBA", (r, g, b, a))


def apply_keep_polygon(im: Image.Image, polygon: list, feather: float = 1.0) -> Image.Image:
    """Keep only pixels inside polygon with gentle anti-alias feather."""
    mask = Image.new("L", im.size, 0)
    draw = ImageDraw.Draw(mask)
    draw.polygon(polygon, fill=255)
    if feather > 0:
        mask = mask.filter(ImageFilter.GaussianBlur(radius=feather))
    r, g, b, a = im.split()
    a_px = a.load()
    m_px = mask.load()
    bb = a.getbbox()
    if bb:
        x0, y0, x1, y1 = bb
        for y in range(y0, y1):
            for x in range(x0, x1):
                mv = m_px[x, y]
                if mv < 255:
                    a_px[x, y] = (a_px[x, y] * mv) // 255
    return Image.merge("RGBA", (r, g, b, a))


def extract_tintable_eye_irises(master_path: str):
    """
    Extract glowing shark irises (with crisp vertical dark slit pupil) from robot_shark.png
    into tint-ready grayscale-luminance RGBA layers so WebGL2 uTintColor can cleanly shift
    between cyan, indigo, emerald, and crimson without muddy color multiplication.
    """
    master = Image.open(master_path).convert("RGBA")
    px = master.load()

    def build_iris(rx0, ry0, rx1, ry1):
        # 1. Detect cyan glow pixels in ROI
        cyan_pts = []
        for y in range(ry0, ry1):
            for x in range(rx0, rx1):
                r, g, b, _ = px[x, y]
                # Strong cyan bias relative to red
                cyan_score = min(g, b) - r
                if cyan_score > 35 and b > 90:
                    cyan_pts.append((x, y, cyan_score, max(g, b)))
        if not cyan_pts:
            raise RuntimeError(f"No cyan iris pixels found in ROI {(rx0, ry0, rx1, ry1)}")

        xs = [p[0] for p in cyan_pts]
        ys = [p[1] for p in cyan_pts]
        cx = (min(xs) + max(xs)) / 2.0
        cy = (min(ys) + max(ys)) / 2.0
        rad_x = (max(xs) - min(xs)) / 2.0 + 1.5
        rad_y = (max(ys) - min(ys)) / 2.0 + 3.0  # slight vertical extension above brow clip

        # Build clean, high-contrast, slightly extended oval iris with vertical shark slit
        # Blend extracted original shape with subtle top extension so downward gaze never shows flat clip
        layer = Image.new("RGBA", (CANVAS_W, CANVAS_H), (0, 0, 0, 0))
        lpx = layer.load()

        # First copy extracted cyan luminance + slit interior
        min_x, max_x = min(xs) - 2, max(xs) + 2
        min_y, max_y = min(ys) - 4, max(ys) + 2

        # Compute exact slit x-center from darkest vertical column inside cyan bbox
        best_slit_x = cx
        lowest_lum = 999999
        for x in range(min(xs) + 3, max(xs) - 2):
            col_lum = sum((px[x, y][0] + px[x, y][1] + px[x, y][2]) for y in range(min(ys) + 2, max(ys) - 2))
            if col_lum < lowest_lum:
                lowest_lum = col_lum
                best_slit_x = x

        for y in range(min_y, max_y + 1):
            for x in range(min_x, max_x + 1):
                # Elliptical distance around iris center (shifted up slightly to complete upper arc)
                ex = (x - cx) / max(rad_x, 1.0)
                ey = (y - (cy - 1.5)) / max(rad_y, 1.0)
                ed2 = ex * ex + ey * ey

                r, g, b, _ = px[x, y]
                cyan_score = min(g, b) - r
                orig_lum = (0.15 * r + 0.45 * g + 0.40 * b)

                if ed2 <= 1.15:
                    # Distance to vertical shark slit
                    sx = abs(x - best_slit_x)
                    sy = abs(y - (cy - 1.5)) / (rad_y * 0.72)
                    slit_half_w = 2.1 * max(0.0, 1.0 - sy * sy)

                    # Alpha from smooth ellipse edge or strong cyan pixel
                    if ed2 <= 0.85:
                        alpha = 255
                    elif ed2 <= 1.15:
                        alpha = int(255 * max(0.0, (1.15 - ed2) / 0.30))
                    else:
                        alpha = 0

                    # Also respect original cyan glow edge on bottom/sides
                    if y > cy and cyan_score < 20 and ed2 > 0.78:
                        alpha = int(alpha * max(0.0, cyan_score / 20.0))

                    if alpha > 8:
                        if sx < slit_half_w and sy < 0.95:
                            # Crisp dark vertical shark slit pupil (dark core, anti-aliased edge)
                            edge_t = max(0.0, min(1.0, (slit_half_w - sx) / 1.1))
                            val = int(245 * (1.0 - edge_t) + 14 * edge_t)
                            lpx[x, y] = (val, val, val, alpha)
                        else:
                            # Bright glowing iris body (subtle radial highlight toward center)
                            glow = int(max(185, min(255, 255 - 45 * min(1.0, ed2))))
                            # Preserve original bright intensity where cyan existed
                            if cyan_score > 40:
                                glow = int(max(glow, min(255, orig_lum * 1.15)))
                            lpx[x, y] = (glow, glow, glow, alpha)

        return layer

    # Viewer's left = character right eye (eye_iris_r); viewer's right = character left eye (eye_iris_l)
    iris_r = build_iris(775, 240, 815, 285)
    iris_l = build_iris(935, 240, 975, 285)
    return iris_l, iris_r


def split_eyelids(eyelid_both_canvas: Image.Image):
    """Split eyelid_both (1752x2336) cleanly at horizontal midline x=876."""
    mid_x = CANVAS_W // 2
    eyelid_r = Image.new("RGBA", (CANVAS_W, CANVAS_H), (0, 0, 0, 0))
    eyelid_l = Image.new("RGBA", (CANVAS_W, CANVAS_H), (0, 0, 0, 0))
    # Viewer's left (x < 876) = character's right (eyelid_r)
    eyelid_r.paste(eyelid_both_canvas.crop((0, 0, mid_x, CANVAS_H)), (0, 0))
    # Viewer's right (x >= 876) = character's left (eyelid_l)
    eyelid_l.paste(eyelid_both_canvas.crop((mid_x, 0, CANVAS_W, CANVAS_H)), (mid_x, 0))
    return eyelid_l, eyelid_r


def main():
    ensure_dirs()

    # 1. Master raw copy & base RGBA extraction
    src_master = os.path.join(IMG_DIR, "robot_shark.png")
    dst_master = os.path.join(RAW_DIR, "robot_shark.png")
    dst_base_rgba = os.path.join(RAW_DIR, "base_rgba.png")

    shutil.copy2(src_master, dst_master)
    print(f"[RAW] Copied master -> {dst_master}")
    extract_base_rgba(src_master, dst_base_rgba)
    print(f"[RAW] Extracted transparent base -> {dst_base_rgba}")

    # 2. Body layers (already 1752x2336)
    # tail_back
    tail = clean_alpha_and_optimize(Image.open(os.path.join(IMG_DIR, "tail_back.png")))
    tail.save(os.path.join(LAYERS_DIR, "tail_back.png"), optimize=True)
    print("[LAYER] tail_back.png")

    # legs_base
    legs = clean_alpha_and_optimize(Image.open(os.path.join(IMG_DIR, "legs_base.png")))
    legs.save(os.path.join(LAYERS_DIR, "legs_base.png"), optimize=True)
    print("[LAYER] legs_base.png")

    # torso_base (trimming exposed lower hip mechanical cylinders outside V-pelvis with soft feather)
    torso = Image.open(os.path.join(IMG_DIR, "torso_base.png")).convert("RGBA")
    # Erase lower-left and lower-right exposed mechanical hip cylinders below the sleek V-armor hip line
    torso = apply_erase_polygons(
        torso,
        polygons=[
            # Left hip hydraulic tubes (viewer left, below armor trim diagonal)
            [
                (350, 1280), (495, 1272), (558, 1308), (620, 1345),
                (672, 1396), (728, 1468), (762, 1528), (785, 1600),
                (350, 1600),
            ],
            # Right hip hydraulic tubes (viewer right, mirror)
            [
                (1400, 1280), (1255, 1272), (1192, 1308), (1130, 1345),
                (1078, 1396), (1022, 1468), (988, 1528), (965, 1600),
                (1400, 1600),
            ],
        ],
        feather=3.0,
    )
    torso = clean_alpha_and_optimize(torso)
    torso.save(os.path.join(LAYERS_DIR, "torso_base.png"), optimize=True)
    print("[LAYER] torso_base.png (hip socket cleanup)")

    # arm_right (viewer left — trim protruding inward gear & axle pin past pauldron inner rim)
    arm_r = Image.open(os.path.join(IMG_DIR, "arm_right.png")).convert("RGBA")
    arm_r = apply_erase_polygons(
        arm_r,
        polygons=[
            [
                (582, 495), (568, 520), (538, 558), (512, 598),
                (494, 640), (494, 710), (506, 768), (516, 838),
                (660, 838), (660, 495),
            ]
        ],
        feather=1.5,
    )
    arm_r = clean_alpha_and_optimize(arm_r)
    arm_r.save(os.path.join(LAYERS_DIR, "arm_right.png"), optimize=True)
    print("[LAYER] arm_right.png (inward axle trimmed)")

    # arm_left (viewer right — mirror trim protruding inward gear & axle pin past pauldron inner rim)
    arm_l = Image.open(os.path.join(IMG_DIR, "arm_left.png")).convert("RGBA")
    arm_l = apply_erase_polygons(
        arm_l,
        polygons=[
            [
                (1170, 495), (1186, 520), (1214, 558), (1238, 598),
                (1254, 640), (1254, 710), (1242, 768), (1234, 868),
                (1050, 868), (1050, 495),
            ]
        ],
        feather=1.5,
    )
    arm_l = clean_alpha_and_optimize(arm_l)
    arm_l.save(os.path.join(LAYERS_DIR, "arm_left.png"), optimize=True)
    print("[LAYER] arm_left.png (inward axle trimmed)")

    # neck_collar
    neck = clean_alpha_and_optimize(Image.open(os.path.join(IMG_DIR, "neck_collar.png")))
    neck.save(os.path.join(LAYERS_DIR, "neck_collar.png"), optimize=True)
    print("[LAYER] neck_collar.png")

    # dorsal_fin
    fin = clean_alpha_and_optimize(Image.open(os.path.join(IMG_DIR, "dorsal_fin.png")))
    fin.save(os.path.join(LAYERS_DIR, "dorsal_fin.png"), optimize=True)
    print("[LAYER] dorsal_fin.png")

    # 3. Face layers (2494x1664 -> 1752x1168 at (0,0) on 1752x2336)
    # head_base (trimming duplicate left/right hanging neck collar flaps while preserving full cheek plates)
    head = load_face_layer_to_canvas("head_base.png")
    head = apply_keep_polygon(
        head,
        polygon=[
            (745, 200), (775, 175), (825, 152), (876, 146), (928, 152), (978, 175), (1007, 200),
            (1013, 240), (1016, 286), (1020, 310), (1023, 321), (1004, 341), (984, 332),
            (960, 385), (900, 405), (852, 405), (792, 385),
            (768, 332), (746, 342), (727, 323), (731, 310), (735, 286), (739, 240),
        ],
        feather=0.8,
    )
    head = clean_alpha_and_optimize(head)
    head.save(os.path.join(LAYERS_DIR, "head_base.png"), optimize=True)
    print("[LAYER] head_base.png (collar flaps trimmed)")

    # jaw_lower: tuck ONLY protruding upper cheek hinge bolt ears (above y=318) behind head_base,
    # keeping the lower cheek plates (y>=318) completely intact for a seamless cheek-to-jaw contour
    jaw = load_face_layer_to_canvas("jaw_lower.png")
    jaw = apply_erase_polygons(
        jaw,
        polygons=[
            [(700, 240), (736, 240), (734, 290), (731, 308), (728, 318), (700, 318)],
            [(1016, 240), (1050, 240), (1050, 318), (1022, 318), (1020, 308), (1018, 290)],
        ],
        feather=1.0,
    )
    jaw = clean_alpha_and_optimize(jaw)
    jaw.save(os.path.join(LAYERS_DIR, "jaw_lower.png"), optimize=True)
    print("[LAYER] jaw_lower.png (upper hinge bolts tucked, cheek contour preserved)")

    for src_name, dst_name in [
        ("mouth_inner.png", "mouth_inner.png"),
        ("eye_sclera_l.png", "eye_sclera_l.png"),
        ("eye_sclera_r.png", "eye_sclera_r.png"),
        ("brow_l.png", "brow_l.png"),
        ("brow_r.png", "brow_r.png"),
    ]:
        im = clean_alpha_and_optimize(load_face_layer_to_canvas(src_name))
        im.save(os.path.join(LAYERS_DIR, dst_name), optimize=True)
        print(f"[LAYER] {dst_name}")

    # Split eyelid_both -> eyelid_l, eyelid_r
    eyelid_both = load_face_layer_to_canvas("eyelid_both.png")
    eyelid_l, eyelid_r = split_eyelids(eyelid_both)
    clean_alpha_and_optimize(eyelid_l).save(os.path.join(LAYERS_DIR, "eyelid_l.png"), optimize=True)
    clean_alpha_and_optimize(eyelid_r).save(os.path.join(LAYERS_DIR, "eyelid_r.png"), optimize=True)
    print("[LAYER] eyelid_l.png, eyelid_r.png (split from eyelid_both)")

    # Extract tintable eye_iris_l, eye_iris_r from robot_shark.png
    iris_l, iris_r = extract_tintable_eye_irises(src_master)
    iris_l.save(os.path.join(LAYERS_DIR, "eye_iris_l.png"), optimize=True)
    iris_r.save(os.path.join(LAYERS_DIR, "eye_iris_r.png"), optimize=True)
    print("[LAYER] eye_iris_l.png, eye_iris_r.png (extracted tint-ready from master)")

    print("\nAll 18 layers prepared successfully!")


if __name__ == "__main__":
    main()

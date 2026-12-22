#!/usr/bin/env python3
"""
prepare_quasar_assets.py — Deterministic 20-layer RGBA asset pipeline for Quasar (Mecha-Dragon).

Reads raw sprites from `img/Quasar/` and produces:
  1. `assets/characters/quasar/raw/Quasar.png`      (canonical 1784x2240 master copy)
  2. `assets/characters/quasar/raw/base_rgba.png`   (background-removed RGBA reference)
  3. `assets/characters/quasar/layers/*.png`        (20 pixel-locked 1784x2240 RGBA layers)

Key operations:
  - Normalizes body layers (892x1120 -> 1784x2240) and maps viewer-side filenames
    (`arm_left/right`, `wing_left/right`, `leg_base`, `tail_back2`) to anatomical IDs
    matching `manifest.json` (`*_left` = viewer right, `*_right` = viewer left).
  - Sub-pixel registers zoomed face layers (895x1120) onto canonical 1784x2240 space
    using canonical master registration (`scale=0.96023, dx=461.91, dy=-0.22`).
  - Uses `head_base-no_brows.png`, `jaw_lower-edited2.png`, `brow_both-only_lines.png`,
    and the user's hand-edited `eye_iris_both.png` (ROI-masked to strip stray paint dust).
  - Extends `mouth_inner` dark cavity downward & behind the upper-right mouth corner so
    opening/closing never exposes a transparent hole to the desktop background.
  - Feathers `head_base` smoothly across the white-on-white cheek overlap over `jaw_lower`
    (stripping dark fringe while keeping black ink lines 100% sharp) so the cheek/jaw seam
    is completely invisible at rest and during jaw motion.
  - Extends upper `eyelid` white plate cleanly so blinking/drowsy never exposes a top seam.
  - Cleans stray alpha noise (< 24), prunes isolated dust (< 30px), and zeros RGB on alpha==0.
"""

import math
import os
import shutil
from collections import deque
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
IMG_DIR = os.path.join(ROOT, "img", "Quasar")
CHAR_DIR = os.path.join(ROOT, "assets", "characters", "quasar")
RAW_DIR = os.path.join(CHAR_DIR, "raw")
LAYERS_DIR = os.path.join(CHAR_DIR, "layers")

CANVAS_W = 1784
CANVAS_H = 2240
FACE_W = 895
FACE_H = 1120


def ensure_dirs():
    os.makedirs(RAW_DIR, exist_ok=True)
    os.makedirs(LAYERS_DIR, exist_ok=True)


def extract_base_rgba(master_path: str, out_path: str):
    """Flood-fill remove pure white exterior background from Quasar.png cleanly."""
    im = Image.open(master_path).convert("RGBA")
    w, h = im.size
    px = im.load()

    def is_bg(r, g, b):
        return r >= 246 and g >= 246 and b >= 246 and (max(r, g, b) - min(r, g, b)) <= 8

    visited = bytearray(w * h)
    bg_mask = bytearray(w * h)
    q = deque()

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

    # Enclosed white background gaps between wings/arms/legs/tail
    for sx, sy in [
        (420, 480), (1360, 480),
        (500, 1450), (1280, 1450),
        (880, 1980),
        (560, 1080), (1220, 1080),
        (650, 1750), (1160, 1750),
        (1340, 1840), (1480, 1780),
    ]:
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
                if not visited[idx] and is_bg(*px[nx, ny][:3]):
                    visited[idx] = 1
                    bg_mask[idx] = 1
                    q.append((nx, ny))

    for y in range(h):
        row = y * w
        for x in range(w):
            if bg_mask[row + x]:
                px[x, y] = (0, 0, 0, 0)

    im.save(out_path, optimize=True)


def clean_alpha_and_optimize(im: Image.Image, alpha_cutoff: int = 24, min_comp_px: int = 30) -> Image.Image:
    """Remove low-alpha noise, prune tiny isolated dust specks, and zero RGB on alpha==0."""
    im = im.convert("RGBA")
    w, h = im.size
    r_ch, g_ch, b_ch, a_ch = im.split()
    a_clean = a_ch.point(lambda v: 0 if v < alpha_cutoff else v)

    if min_comp_px > 0:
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
                        if len(comp) < min_comp_px:
                            for cx, cy in comp:
                                a_px[cx, cy] = 0

    bb = a_clean.getbbox()
    if bb is None:
        return Image.new("RGBA", (w, h), (0, 0, 0, 0))

    out = Image.merge("RGBA", (r_ch, g_ch, b_ch, a_clean))
    mask_nonzero = a_clean.point(lambda v: 255 if v > 0 else 0)
    compact = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    compact.paste(out, (0, 0), mask_nonzero)
    cr, cg, cb, _ = compact.split()
    return Image.merge("RGBA", (cr, cg, cb, a_clean))


def find_eye_centers(im: Image.Image, y_min: int, y_max: int, x_min: int, x_max: int, x_mid: int):
    px = im.load()
    left_pts, right_pts = [], []
    for y in range(y_min, y_max):
        for x in range(x_min, x_max):
            r, g, b = px[x, y][:3]
            a = px[x, y][3] if im.mode == "RGBA" else 255
            if a > 128 and b > 140 and (b - r) > 50 and g > 100:
                if x < x_mid:
                    right_pts.append((x, y))
                else:
                    left_pts.append((x, y))

    def stats(pts):
        xs = [p[0] for p in pts]
        ys = [p[1] for p in pts]
        return (
            sum(xs) / len(xs),
            sum(ys) / len(ys),
            min(xs),
            min(ys),
            max(xs),
            max(ys),
        )

    return stats(right_pts), stats(left_pts)


def compute_face_registration():
    """
    Canonical sub-pixel face (895x1120) -> master (1784x2240) registration.
    Locked to the measured eye-centroid alignment against Quasar.png so hand-edits
    to eye_iris_both.png never shift head_base / jaw_lower / brows.
    """
    return 0.96023, 461.91, -0.22, 874


def mask_eye_iris_roi(im: Image.Image) -> Image.Image:
    """Keep only pixels inside the face eye region (removes stray paint dust outside eyes)."""
    im = im.convert("RGBA")
    if im.size != (FACE_W, FACE_H):
        im = im.resize((FACE_W, FACE_H), Image.LANCZOS)
    px = im.load()
    for y in range(FACE_H):
        for x in range(FACE_W):
            if not (280 <= x <= 580 and 200 <= y <= 340):
                px[x, y] = (0, 0, 0, 0)
    return im


def patch_left_mouth_corner(jaw_im: Image.Image, master_im: Image.Image) -> Image.Image:
    """
    Restore the tiny ~8px missing white cheek + curved black lower-lip edge at Quasar's
    character-left (viewer-right) mouth corner (x=950..974, y=325..348) from Quasar.png
    so the corner forms a crisp, natural tapered smile instead of a notched cutout.
    """
    out = jaw_im.copy()
    jpx = out.load()
    mpx = master_im.load()
    for y in range(325, 348):
        for x in range(950, 974):
            if jpx[x, y][3] >= 240:
                continue
            mr, mg, mb, _ = mpx[x, y]
            lum = (mr + mg + mb) // 3
            # Never copy blue tongue pixels
            if mb - mr > 32:
                continue
            # Copy white cheek pixels AND the crisp black lower-lip outline immediately bordering white cheek on the right
            if lum >= 75:
                jpx[x, y] = (mr, mg, mb, 255)
            else:
                has_white_right = any(
                    ((mpx[rx, y][0] + mpx[rx, y][1] + mpx[rx, y][2]) // 3) >= 120
                    and (mpx[rx, y][2] - mpx[rx, y][0]) <= 32
                    for rx in range(x + 1, min(975, x + 4))
                )
                if has_white_right:
                    jpx[x, y] = (mr, mg, mb, 255)
    return out


def fill_mouth_corner_backing(mi_im: Image.Image, hb_im: Image.Image, jl_im: Image.Image) -> Image.Image:
    """
    Expand dark mouth interior cavity behind upper-left/right mouth corners so
    there is zero transparent hole peeking through to the desktop background.
    Strictly stays behind head_base/jaw_lower (never pokes outside the lip smile-line).
    """
    out = mi_im.copy()
    mpx = out.load()
    hpx = hb_im.load()
    jpx = jl_im.load()
    # 1) Dilate dark cavity slightly around the existing mouth silhouette inside mouth bounds
    for _ in range(10):
        updates = []
        for y in range(326, 434):
            for x in range(784, 966):
                if mpx[x, y][3] < 245:
                    for nx, ny in ((x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)):
                        if mpx[nx, ny][3] >= 240:
                            updates.append((x, y))
                            break
        for x, y in updates:
            if mpx[x, y][3] < 200:
                mpx[x, y] = (18, 24, 34, 255)
    # 2) Guarantee any remaining transparent gap inside the mouth opening (between head_base & jaw_lower) is filled
    for y in range(327, 420):
        for x in range(790, 966):
            if mpx[x, y][3] < 245 and hpx[x, y][3] < 245 and jpx[x, y][3] < 245:
                # Only fill if enclosed horizontally by opaque head/jaw/mouth pixels on left & right
                has_left = any(
                    hpx[lx, y][3] >= 200 or jpx[lx, y][3] >= 200 or mpx[lx, y][3] >= 200
                    for lx in range(max(770, x - 24), x)
                )
                has_right = any(
                    hpx[rx, y][3] >= 200 or jpx[rx, y][3] >= 200 or mpx[rx, y][3] >= 200
                    for rx in range(x + 1, min(985, x + 24))
                )
                if has_left and has_right:
                    mpx[x, y] = (18, 24, 34, 255)
    return out


def feather_head_jaw_seam(hb_im: Image.Image, jl_im: Image.Image, max_dist: int = 18) -> Image.Image:
    """
    Smoothly feather head_base's interior white cheek cut edges over jaw_lower's matching
    cheek tabs (and strip dark anti-aliased cut fringe), while keeping all black ink outlines,
    mouth edges, and cheek spikes 100% opaque and razor-sharp.
    """
    out = hb_im.copy()
    hpx = out.load()
    jpx = jl_im.load()
    x0, y0, x1, y1 = 740, 290, 1030, 440
    dist = {}
    q = deque()

    for y in range(y0, y1):
        for x in range(x0, x1):
            ha = hpx[x, y][3]
            jr, jg, jb, ja = jpx[x, y]
            jlum = (jr + jg + jb) / 3.0
            in_cheek_band = (765 <= x <= 822 and 340 <= y <= 405) or (955 <= x <= 1008 and 328 <= y <= 405)
            if in_cheek_band and ha < 128 and ja >= 240 and jlum > 140:
                for nx, ny in ((x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)):
                    if hpx[nx, ny][3] >= 128:
                        dist[(x, y)] = 0
                        q.append((x, y))
                        break

    while q:
        cx, cy = q.popleft()
        cd = dist[(cx, cy)]
        if cd >= max_dist:
            continue
        for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
            if x0 <= nx < x1 and y0 <= ny < y1 and (nx, ny) not in dist:
                hr, hg, hb_, ha = hpx[nx, ny]
                jr, jg, jb_, ja = jpx[nx, ny]
                hlum = (hr + hg + hb_) / 3.0
                jlum = (jr + jg + jb_) / 3.0
                if ha > 0 and ja >= 240 and jlum > 140 and (hlum > 135 or ha < 220):
                    dist[(nx, ny)] = cd + 1
                    q.append((nx, ny))

    for (x, y), d in dist.items():
        hr, hg, hb_, ha = hpx[x, y]
        if ha == 0:
            continue
        hlum = (hr + hg + hb_) / 3.0
        if d <= 2 and hlum < 140:
            hpx[x, y] = (0, 0, 0, 0)
        else:
            t = max(0.0, min(1.0, (d - 1.0) / (max_dist - 1.0)))
            smooth = t * t * (3.0 - 2.0 * t)
            na = int(round(ha * smooth))
            if na < 4:
                hpx[x, y] = (0, 0, 0, 0)
            else:
                hpx[x, y] = (hr, hg, hb_, na)
    return out


def map_face_to_canvas(im: Image.Image, scale: float, dx: float, dy: float) -> Image.Image:
    im = im.convert("RGBA")
    if im.size != (FACE_W, FACE_H):
        im = im.resize((FACE_W, FACE_H), Image.LANCZOS)
    nw = max(1, int(round(FACE_W * scale)))
    nh = max(1, int(round(FACE_H * scale)))
    im_s = im.resize((nw, nh), Image.LANCZOS)
    canvas = Image.new("RGBA", (CANVAS_W, CANVAS_H), (0, 0, 0, 0))
    canvas.paste(im_s, (int(round(dx)), int(round(dy))))
    return canvas


def extend_mouth_inner_down(im: Image.Image) -> Image.Image:
    """Extend dark mouth cavity downward by 22px in face space behind jaw_lower so wide opening never shows a slit."""
    im = im.convert("RGBA")
    if im.size != (FACE_W, FACE_H):
        im = im.resize((FACE_W, FACE_H), Image.LANCZOS)
    out = im.copy()
    mpx = out.load()
    orig = im.load()
    for x in range(342, 518):
        bot_y = None
        for y in range(445, 335, -1):
            if orig[x, y][3] >= 180:
                bot_y = y
                break
        if bot_y is not None:
            edge_t = min((x - 342) / 18.0, (518 - x) / 18.0, 1.0)
            ext_h = int(22 * max(0.0, edge_t))
            for step in range(1, ext_h + 1):
                ny = bot_y + step
                if ny < FACE_H and mpx[x, ny][3] < 255:
                    mpx[x, ny] = (18, 24, 34, 255)
    return out


def extend_eyelid_up(im: Image.Image) -> Image.Image:
    """Extend white eyelid plating upward by 28px in face space so blinking/drowsy never exposes an upper cut."""
    im = im.convert("RGBA")
    if im.size != (FACE_W, FACE_H):
        im = im.resize((FACE_W, FACE_H), Image.LANCZOS)
    out = im.copy()
    px = out.load()
    bb = im.getchannel("A").point(lambda v: 255 if v >= 24 else 0).getbbox()
    if not bb:
        return out
    x0, y0, x1, y1 = bb
    for x in range(x0, x1):
        top_y = None
        for y in range(y0, y1):
            if px[x, y][3] > 200:
                top_y = y
                break
        if top_y is not None:
            fill_col = (242, 244, 247, 255)
            for ny in range(max(0, top_y - 28), top_y):
                if px[x, ny][3] < 255:
                    px[x, ny] = fill_col
    return out


def clean_brow_lines_only(im: Image.Image) -> Image.Image:
    """
    Keep ONLY the crisp upper forehead brow strokes from `brow_both-only_lines.png`
    (canonical y < 230) and strip both:
      1) the duplicate lower eyelid crease lines (already baked into `head_base.png`), and
      2) the opaque white/gray skin patches that otherwise swing across `eye_sclera_l/r`
         when brows tilt during `thinking` / `error`.
    """
    out = im.copy()
    px = out.load()
    bb = out.getchannel("A").getbbox()
    if not bb:
        return out
    x0, y0, x1, y1 = bb
    for y in range(y0, y1):
        for x in range(x0, x1):
            r, g, b, a = px[x, y]
            if a == 0:
                continue
            # Remove duplicate lower eyelid crease & hanging cheek shadow below the brow ridge
            if y >= 229:
                px[x, y] = (0, 0, 0, 0)
                continue
            lum = 0.299 * r + 0.587 * g + 0.114 * b
            if lum > 175.0:
                px[x, y] = (0, 0, 0, 0)
            else:
                t = max(0.0, min(1.0, (175.0 - lum) / 55.0))
                na = int(round(a * t))
                px[x, y] = (r, g, b, na) if na >= 12 else (0, 0, 0, 0)
    return out


def split_lr_canvas(im: Image.Image, split_x: int):
    """Split canonical canvas at split_x into anatomical (left = viewer right, right = viewer left)."""
    w, h = im.size
    im_r = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    im_l = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    im_r.paste(im.crop((0, 0, split_x, h)), (0, 0))
    im_l.paste(im.crop((split_x, 0, w, h)), (split_x, 0))
    return im_l, im_r


def draw_cel_dragon_iris(cx: float, cy: float, rx: float, ry: float) -> Image.Image:
    """
    Procedurally render a crisp 4x-supersampled FLAT cel-shaded cyan dragon iris
    with a razor-sharp vertical dragon slit pupil (matching Quasar.png's cel art style,
    zero realistic 3D gradients or uncanny catchlights).
    """
    ss = 4
    pad = 8
    x0 = int(math.floor(cx - rx - pad))
    y0 = int(math.floor(cy - ry - pad))
    x1 = int(math.ceil(cx + rx + pad))
    y1 = int(math.ceil(cy + ry + pad))
    pw, ph = x1 - x0, y1 - y0
    hi = Image.new("RGBA", (pw * ss, ph * ss), (0, 0, 0, 0))
    hpx = hi.load()

    lcx = (cx - x0) * ss
    lcy = (cy - y0) * ss
    lrx = rx * ss
    lry = ry * ss

    # Flat cel palette sampled directly from Quasar.png
    col_body = (44, 214, 255)   # Crisp cel cyan-blue
    col_edge = (22, 148, 216)   # Clean cel outer ring (thin)
    col_slit = (12, 18, 26)     # Sharp dark vertical dragon slit pupil

    for py in range(ph * ss):
        dy = (py - lcy) / lry
        for px_i in range(pw * ss):
            dx = (px_i - lcx) / lrx
            d2 = dx * dx + dy * dy
            if d2 > 1.08:
                continue
            d = math.sqrt(d2)
            if d <= 0.94:
                a = 255
            elif d <= 1.04:
                a = int(255 * (1.04 - d) / 0.10)
            else:
                a = 0
            if a <= 0:
                continue

            # Thin crisp cel border band (hard transition, no 3D spherical shading)
            if d > 0.82:
                edge_t = min(1.0, (d - 0.82) / 0.08)
                r = col_body[0] * (1.0 - edge_t) + col_edge[0] * edge_t
                g = col_body[1] * (1.0 - edge_t) + col_edge[1] * edge_t
                b = col_body[2] * (1.0 - edge_t) + col_edge[2] * edge_t
            else:
                r, g, b = col_body

            # Crisp vertical dragon slit pupil
            slit_y = abs(dy) / 0.66
            if slit_y < 1.0:
                slit_half_w = 0.24 * math.pow(1.0 - slit_y * slit_y, 0.72)
                adx = abs(dx)
                if adx < slit_half_w + 0.04:
                    t = max(0.0, min(1.0, (slit_half_w + 0.04 - adx) / 0.07))
                    r = r * (1.0 - t) + col_slit[0] * t
                    g = g * (1.0 - t) + col_slit[1] * t
                    b = b * (1.0 - t) + col_slit[2] * t

            hpx[px_i, py] = (int(r), int(g), int(b), a)

    lo = hi.resize((pw, ph), Image.LANCZOS)
    canvas = Image.new("RGBA", (CANVAS_W, CANVAS_H), (0, 0, 0, 0))
    canvas.paste(lo, (x0, y0))
    return canvas


def dilate_edge_rgb(im: Image.Image, passes: int = 3) -> Image.Image:
    """
    Bleed opaque edge RGB outward by `passes` pixels into alpha==0 neighbors
    so WebGL2 linear/mipmap filtering never creates a dark hairline across white-on-white seams.
    """
    im = im.convert("RGBA")
    w, h = im.size
    px = im.load()
    bb = im.getchannel("A").getbbox()
    if not bb:
        return im
    x0 = max(0, bb[0] - passes - 1)
    y0 = max(0, bb[1] - passes - 1)
    x1 = min(w, bb[2] + passes + 1)
    y1 = min(h, bb[3] + passes + 1)

    for _ in range(passes):
        updates = []
        for y in range(y0, y1):
            for x in range(x0, x1):
                r, g, b, a = px[x, y]
                if a == 0 and (r | g | b) == 0:
                    sr = sg = sb = cnt = 0
                    for nx, ny in ((x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)):
                        if x0 <= nx < x1 and y0 <= ny < y1:
                            nr, ng, nb, na = px[nx, ny]
                            if na > 0 or (nr | ng | nb) != 0:
                                sr += nr
                                sg += ng
                                sb += nb
                                cnt += 1
                    if cnt > 0:
                        updates.append((x, y, (sr // cnt, sg // cnt, sb // cnt, 0)))
        for x, y, val in updates:
            px[x, y] = val
    return im


def main():
    ensure_dirs()

    # 1. Master raw copy & base RGBA extraction
    src_master = os.path.join(IMG_DIR, "Quasar.png")
    dst_master = os.path.join(RAW_DIR, "Quasar.png")
    dst_base_rgba = os.path.join(RAW_DIR, "base_rgba.png")
    shutil.copy2(src_master, dst_master)
    extract_base_rgba(src_master, dst_base_rgba)
    print(f"[RAW] Master & base_rgba ready -> {RAW_DIR}")

    # 2. Body layers (892x1120 -> 1784x2240, normalized to anatomical IDs)
    # Note: img/Quasar/arm_left & wing_left are viewer's LEFT (= anatomical *_right).
    body_map = [
        ("tail_back2.png", "tail_back.png"),
        ("wing_right.png", "wing_left.png"),   # viewer right = anatomical left
        ("wing_left.png", "wing_right.png"),   # viewer left  = anatomical right
        ("leg_base.png", "legs_base.png"),
        ("torso_base.png", "torso_base.png"),
        ("arm_right.png", "arm_left.png"),     # viewer right = anatomical left
        ("arm_left.png", "arm_right.png"),     # viewer left  = anatomical right
        ("neck_collar.png", "neck_collar.png"),
    ]
    for src_name, dst_name in body_map:
        im = Image.open(os.path.join(IMG_DIR, src_name)).convert("RGBA")
        if im.size != (CANVAS_W, CANVAS_H):
            im = im.resize((CANVAS_W, CANVAS_H), Image.LANCZOS)
        im = clean_alpha_and_optimize(im)
        im.save(os.path.join(LAYERS_DIR, dst_name), optimize=True)
        print(f"[BODY] {src_name:18s} -> {dst_name:16s} bbox={im.getchannel('A').getbbox()}")

    # 3. Canonical face->master registration (locked so iris hand-edits never shift head/jaw)
    scale, dx, dy, split_x = compute_face_registration()
    print(f"[REG] face->master: scale={scale:.5f}, dx={dx:.2f}, dy={dy:.2f}, split_x={split_x}")

    # Single face layers (horns, head_base, jaw_lower, mouth_inner)
    horns_im = clean_alpha_and_optimize(
        map_face_to_canvas(Image.open(os.path.join(IMG_DIR, "horns.png")).convert("RGBA"), scale, dx, dy)
    )
    horns_im.save(os.path.join(LAYERS_DIR, "horns.png"), optimize=True)
    print(f"[FACE] {'horns.png':24s} -> {'horns.png':16s} bbox={horns_im.getchannel('A').getbbox()}")

    master_im = Image.open(src_master).convert("RGBA")
    jaw_im = clean_alpha_and_optimize(
        map_face_to_canvas(Image.open(os.path.join(IMG_DIR, "jaw_lower-edited2.png")).convert("RGBA"), scale, dx, dy)
    )
    jaw_im = patch_left_mouth_corner(jaw_im, master_im)
    head_im = clean_alpha_and_optimize(
        map_face_to_canvas(Image.open(os.path.join(IMG_DIR, "head_base-no_brows.png")).convert("RGBA"), scale, dx, dy)
    )
    mouth_raw = extend_mouth_inner_down(Image.open(os.path.join(IMG_DIR, "mouth_inner.png")).convert("RGBA"))
    mouth_im = clean_alpha_and_optimize(map_face_to_canvas(mouth_raw, scale, dx, dy))
    mouth_im = clean_alpha_and_optimize(fill_mouth_corner_backing(mouth_im, head_im, jaw_im))

    # Feather head_base interior cheek cut over jaw_lower + apply 3px RGB edge-bleed to kill mipmap seams
    head_im = dilate_edge_rgb(feather_head_jaw_seam(head_im, jaw_im, max_dist=18), passes=3)
    jaw_im = dilate_edge_rgb(jaw_im, passes=3)

    head_im.save(os.path.join(LAYERS_DIR, "head_base.png"), optimize=True)
    jaw_im.save(os.path.join(LAYERS_DIR, "jaw_lower.png"), optimize=True)
    mouth_im.save(os.path.join(LAYERS_DIR, "mouth_inner.png"), optimize=True)
    print(f"[FACE] {'head_base-no_brows.png':24s} -> {'head_base.png':16s} bbox={head_im.getchannel('A').getbbox()}")
    print(f"[FACE] {'jaw_lower-edited2.png':24s} -> {'jaw_lower.png':16s} bbox={jaw_im.getchannel('A').getbbox()}")
    print(f"[FACE] {'mouth_inner.png':24s} -> {'mouth_inner.png':16s} bbox={mouth_im.getchannel('A').getbbox()}")

    # Paired face layers (split into anatomical *_l = viewer right, *_r = viewer left)
    # Note: brow_both-only_lines has delicate strokes, so use lower min_comp_px=10.
    face_pairs = [
        ("eye_sclera_both.png", "eye_sclera", None, 30),
        ("eye_iris_both.png", "eye_iris", mask_eye_iris_roi, 30),
        ("eyelid_both.png", "eyelid", extend_eyelid_up, 30),
        ("brow_both-only_lines.png", "brow", None, 10),
    ]
    for src_name, stem, pre_fn, min_comp in face_pairs:
        im = Image.open(os.path.join(IMG_DIR, src_name)).convert("RGBA")
        if pre_fn:
            im = pre_fn(im)
        mapped = map_face_to_canvas(im, scale, dx, dy)
        if stem == "brow":
            mapped = clean_brow_lines_only(mapped)
        im_l, im_r = split_lr_canvas(mapped, split_x)
        im_l = clean_alpha_and_optimize(im_l, min_comp_px=min_comp)
        im_r = clean_alpha_and_optimize(im_r, min_comp_px=min_comp)
        im_l.save(os.path.join(LAYERS_DIR, f"{stem}_l.png"), optimize=True)
        im_r.save(os.path.join(LAYERS_DIR, f"{stem}_r.png"), optimize=True)
        print(
            f"[PAIR] {src_name:24s} -> {stem}_l bbox={im_l.getchannel('A').getbbox()} | "
            f"{stem}_r bbox={im_r.getchannel('A').getbbox()}"
        )
    print("\nAll 20 Quasar layers prepared successfully!")


if __name__ == "__main__":
    main()

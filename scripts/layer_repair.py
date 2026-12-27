#!/usr/bin/env python3
"""
layer_repair.py - Shared RGBA layer cleanup & gap-repair utilities for character pipelines.

Pure-Pillow zero-dependency core with optional OpenCV (`cv2` + `numpy`) Poisson blending.
Designed so per-character `prepare_*_assets.py` scripts can delegate generic operations here
while keeping character-specific wrappers easy to inspect or roll back individually.

Exports:
  Common pipeline utilities:
    - extract_base_rgba(...)
    - clean_alpha_and_optimize(...)
    - dilate_edge_rgb(...)
    - split_lr_canvas(...)
    - apply_erase_polygons(...)
    - apply_keep_polygon(...)

  Gap & fringe repair primitives:
    - extend_backing_behind(...)       # Occluder-aware inward edge extrusion
    - patch_missing_from_master(...)   # Missing-silhouette (master - assembled) copier
    - decontaminate_fringe(...)        # Alpha unpremultiply halo/fringe removal
    - seamless_blend_patch(...)        # Poisson clone (cv2) with Pillow feather fallback
"""

from collections import deque
from PIL import Image, ImageChops, ImageDraw, ImageFilter

try:
    import cv2  # type: ignore
    import numpy as np  # type: ignore

    HAS_CV2 = True
except ImportError:
    cv2 = None
    np = None
    HAS_CV2 = False


# ---------------------------------------------------------------------------
# 1. Common Pipeline Utilities
# ---------------------------------------------------------------------------

def extract_base_rgba(
    master_path: str,
    out_path: str,
    interior_seeds: list[tuple[int, int]] | None = None,
    bg_threshold: int = 246,
    chroma_tol: int = 8,
    decontaminate_white: bool = False,
) -> Image.Image:
    """
    Flood-fill remove near-white exterior & seeded interior background pockets from a master
    illustration and save the resulting RGBA reference to `out_path`.
    """
    im = Image.open(master_path).convert("RGBA")
    w, h = im.size
    px = im.load()

    def is_bg(r: int, g: int, b: int) -> bool:
        return (
            r >= bg_threshold
            and g >= bg_threshold
            and b >= bg_threshold
            and (max(r, g, b) - min(r, g, b)) <= chroma_tol
        )

    visited = bytearray(w * h)
    bg_mask = bytearray(w * h)
    q: deque[tuple[int, int]] = deque()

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

    for sx, sy in interior_seeds or ():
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
            elif decontaminate_white:
                touch_bg = False
                for nx, ny in ((x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)):
                    if 0 <= nx < w and 0 <= ny < h and bg_mask[ny * w + nx]:
                        touch_bg = True
                        break
                if touch_bg:
                    r, g, b, _ = px[x, y]
                    lum = (r + g + b) / 3.0
                    if lum > 175:
                        a = max(0, min(255, int(round((250.0 - lum) / (250.0 - 165.0) * 255))))
                        if a < 16:
                            px[x, y] = (0, 0, 0, 0)
                        else:
                            af = a / 255.0
                            nr = max(0, min(255, int((r - 253 * (1.0 - af)) / af)))
                            ng = max(0, min(255, int((g - 254 * (1.0 - af)) / af)))
                            nb = max(0, min(255, int((b - 253 * (1.0 - af)) / af)))
                            px[x, y] = (nr, ng, nb, a)

    im.save(out_path, optimize=True)
    return im


def clean_alpha_and_optimize(
    im: Image.Image,
    alpha_cutoff: int = 24,
    min_comp_px: int = 30,
) -> Image.Image:
    """
    Strip stray low-alpha noise (< alpha_cutoff), prune isolated dust components
    (< min_comp_px), and zero RGB wherever alpha == 0.
    """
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


def dilate_edge_rgb(im: Image.Image, passes: int = 3) -> Image.Image:
    """
    Bleed opaque edge RGB outward by `passes` pixels into alpha == 0 neighbors
    to prevent dark linear/mipmap hairlines across light-on-light seams.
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


def split_lr_canvas(im: Image.Image, split_x: int) -> tuple[Image.Image, Image.Image]:
    """
    Split canonical canvas at `split_x` into anatomical `(left, right)`:
      - `left`  = viewer right (`x >= split_x`)
      - `right` = viewer left  (`x < split_x`)
    """
    w, h = im.size
    im_r = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    im_l = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    im_r.paste(im.crop((0, 0, split_x, h)), (0, 0))
    im_l.paste(im.crop((split_x, 0, w, h)), (split_x, 0))
    return im_l, im_r


def apply_erase_polygons(im: Image.Image, polygons: list, feather: float = 1.0) -> Image.Image:
    """Erase specified polygon regions from alpha channel with optional Gaussian feather."""
    im = im.convert("RGBA")
    mask = Image.new("L", im.size, 255)
    draw = ImageDraw.Draw(mask)
    for poly in polygons:
        draw.polygon(poly, fill=0)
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


def apply_keep_polygon(im: Image.Image, polygon: list, feather: float = 1.0) -> Image.Image:
    """Keep only pixels inside `polygon` with optional Gaussian feather."""
    im = im.convert("RGBA")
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


# ---------------------------------------------------------------------------
# 2. Gap & Fringe Repair Primitives
# ---------------------------------------------------------------------------

# Neighbor offsets pointing FROM a candidate empty pixel TO its source opaque neighbor
_DIR_SRC_OFFSETS = {
    "all": ((-1, 0), (1, 0), (0, -1), (0, 1)),
    "up": ((0, 1), (-1, 1), (1, 1)),         # grow upward from pixels below
    "down": ((0, -1), (-1, -1), (1, -1)),    # grow downward from pixels above
    "left": ((1, 0), (1, -1), (1, 1)),       # grow leftward from pixels to the right
    "right": ((-1, 0), (-1, -1), (-1, 1)),   # grow rightward from pixels to the left
    "horizontal": ((-1, 0), (1, 0)),
    "vertical": ((0, -1), (0, 1)),
}


def extend_backing_behind(
    layer_im: Image.Image,
    occluder_im: Image.Image,
    pad_px: int = 24,
    direction: str = "all",
    roi: tuple[int, int, int, int] | None = None,
    exclude_mask: Image.Image | None = None,
    min_src_alpha: int = 180,
    min_occ_alpha: int = 180,
) -> Image.Image:
    """
    Occluder-aware inward edge extrusion.

    Expands opaque edge pixels of `layer_im` up to `pad_px` pixels strictly into pixels
    covered by `occluder_im` (alpha >= min_occ_alpha), preventing seam gaps during rigging
    motion without ever spilling outside the foreground occluder.
    """
    if direction not in _DIR_SRC_OFFSETS:
        raise ValueError(f"Unsupported direction '{direction}'; expected one of {sorted(_DIR_SRC_OFFSETS)}")

    out = layer_im.convert("RGBA")
    occ_a = occluder_im.convert("RGBA").getchannel("A")
    w, h = out.size
    if occ_a.size != (w, h):
        raise ValueError(f"Occluder size {occ_a.size} != layer size {(w, h)}")

    ex_px = exclude_mask.convert("L").load() if exclude_mask is not None else None
    occ_px = occ_a.load()
    px = out.load()

    bb = out.getchannel("A").getbbox()
    if not bb or pad_px <= 0:
        return out

    x0 = max(0, bb[0] - pad_px)
    y0 = max(0, bb[1] - pad_px)
    x1 = min(w, bb[2] + pad_px)
    y1 = min(h, bb[3] + pad_px)
    if roi is not None:
        rx0, ry0, rx1, ry1 = roi
        x0 = max(x0, rx0)
        y0 = max(y0, ry0)
        x1 = min(x1, rx1)
        y1 = min(y1, ry1)
    if x0 >= x1 or y0 >= y1:
        return out

    offsets = _DIR_SRC_OFFSETS[direction]

    # Frontier-driven BFS: O(changed_pixels) instead of scanning full ROI every pass
    frontier: set[tuple[int, int]] = set()
    for y in range(y0, y1):
        for x in range(x0, x1):
            if px[x, y][3] < min_src_alpha and occ_px[x, y] >= min_occ_alpha:
                if ex_px is not None and ex_px[x, y] > 0:
                    continue
                for ox, oy in offsets:
                    nx, ny = x + ox, y + oy
                    if x0 <= nx < x1 and y0 <= ny < y1 and px[nx, ny][3] >= min_src_alpha:
                        frontier.add((x, y))
                        break

    # Inverse offsets for queuing next ring of empty pixels
    inv_offsets = tuple((-ox, -oy) for ox, oy in offsets)

    for _ in range(pad_px):
        if not frontier:
            break
        updates: list[tuple[int, int, tuple[int, int, int, int]]] = []
        next_frontier: set[tuple[int, int]] = set()
        for x, y in frontier:
            if px[x, y][3] >= min_src_alpha:
                continue
            sr = sg = sb = cnt = 0
            for ox, oy in offsets:
                nx, ny = x + ox, y + oy
                if x0 <= nx < x1 and y0 <= ny < y1:
                    nr, ng, nb, na = px[nx, ny]
                    if na >= min_src_alpha:
                        sr += nr
                        sg += ng
                        sb += nb
                        cnt += 1
            if cnt > 0:
                updates.append((x, y, (sr // cnt, sg // cnt, sb // cnt, 255)))
        for x, y, val in updates:
            px[x, y] = val
            for ix, iy in inv_offsets:
                nx, ny = x + ix, y + iy
                if x0 <= nx < x1 and y0 <= ny < y1:
                    if px[nx, ny][3] < min_src_alpha and occ_px[nx, ny] >= min_occ_alpha:
                        if ex_px is None or ex_px[nx, ny] == 0:
                            next_frontier.add((nx, ny))
        frontier = next_frontier

    return out


def patch_missing_from_master(
    target_im: Image.Image,
    master_im: Image.Image,
    assembled_im: Image.Image,
    roi: tuple[int, int, int, int] | None = None,
    feather: float = 1.0,
    alpha_thresh: int = 128,
    skip_color_fn=None,
) -> Image.Image:
    """
    Copy missing silhouette pixels (`master - assembled`) inside `roi` from `master_im`
    onto `target_im`, with optional feathering and color filter (`skip_color_fn(r, g, b)`).
    """
    out = target_im.convert("RGBA")
    master = master_im.convert("RGBA")
    assembled = assembled_im.convert("RGBA")
    w, h = out.size
    if master.size != (w, h) or assembled.size != (w, h):
        raise ValueError("target_im, master_im, and assembled_im must share identical dimensions")

    m_mask = master.getchannel("A").point(lambda v: 255 if v >= alpha_thresh else 0)
    a_mask = assembled.getchannel("A").point(lambda v: 255 if v >= alpha_thresh else 0)
    missing = ImageChops.subtract(m_mask, a_mask)

    if roi is not None:
        rx0, ry0, rx1, ry1 = roi
        roi_mask = Image.new("L", (w, h), 0)
        ImageDraw.Draw(roi_mask).rectangle((rx0, ry0, rx1 - 1, ry1 - 1), fill=255)
        missing = ImageChops.darker(missing, roi_mask)

    bb = missing.getbbox()
    if not bb:
        return out

    if skip_color_fn is not None:
        m_px = master.load()
        miss_px = missing.load()
        x0, y0, x1, y1 = bb
        for y in range(y0, y1):
            for x in range(x0, x1):
                if miss_px[x, y] > 0:
                    r, g, b, _ = m_px[x, y]
                    if skip_color_fn(r, g, b):
                        miss_px[x, y] = 0

    if feather > 0:
        # Feather outward slightly, then clamp strictly inside master silhouette
        missing = ImageChops.darker(missing.filter(ImageFilter.GaussianBlur(radius=feather)), m_mask)

    patch = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    patch_a = ImageChops.multiply(master.getchannel("A"), missing)
    pr, pg, pb, _ = master.split()
    patch = Image.merge("RGBA", (pr, pg, pb, patch_a))
    return Image.alpha_composite(out, patch)


def decontaminate_fringe(
    im: Image.Image,
    bg_rgb: tuple[int, int, int] = (255, 255, 255),
    min_alpha: int = 1,
    max_alpha: int = 245,
    only_near_transparent: bool = False,
) -> Image.Image:
    """
    Remove background color bleed from semi-transparent edge pixels via alpha unpremultiplication:
      C_true = clamp((C - (1 - a) * C_bg) / a, 0, 255)
    Preserves soft anti-aliasing and shadows without hard alpha thresholding.
    """
    out = im.convert("RGBA")
    w, h = out.size
    bb = out.getchannel("A").getbbox()
    if not bb:
        return out

    br, bg, bb_ch = bg_rgb
    px = out.load()
    x0, y0, x1, y1 = bb

    for y in range(y0, y1):
        for x in range(x0, x1):
            r, g, b, a = px[x, y]
            if min_alpha <= a <= max_alpha:
                if only_near_transparent:
                    near_t = False
                    for nx, ny in ((x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)):
                        if nx < 0 or ny < 0 or nx >= w or ny >= h or px[nx, ny][3] == 0:
                            near_t = True
                            break
                    if not near_t:
                        continue
                af = a / 255.0
                inv = 1.0 - af
                nr = max(0, min(255, int(round((r - inv * br) / af))))
                ng = max(0, min(255, int(round((g - inv * bg) / af))))
                nb = max(0, min(255, int(round((b - inv * bb_ch) / af))))
                px[x, y] = (nr, ng, nb, a)

    return out


def seamless_blend_patch(
    base_im: Image.Image,
    patch_im: Image.Image,
    mask_im: Image.Image | None = None,
    feather_px: int = 6,
    mode: str = "normal",
) -> tuple[Image.Image, str]:
    """
    Blend a localized repair `patch_im` seamlessly onto `base_im`.

    - Uses OpenCV Poisson Blending (`cv2.seamlessClone`) when `cv2` + `numpy` are available.
    - Falls back cleanly to pure-Pillow inward-feathered alpha compositing otherwise.

    Returns `(blended_rgba, backend)` where `backend` is `"poisson_cv2"` or `"feather_pillow"`.
    """
    base = base_im.convert("RGBA")
    patch = patch_im.convert("RGBA")
    if patch.size != base.size:
        raise ValueError(f"Patch size {patch.size} != base size {base.size}")

    raw_mask = (
        mask_im.convert("L")
        if mask_im is not None
        else patch.getchannel("A").point(lambda v: 255 if v >= 128 else 0)
    )
    bb = raw_mask.getbbox()
    if not bb:
        return base, "noop"

    if HAS_CV2:
        x0, y0, x1, y1 = bb
        cx = (x0 + x1) // 2
        cy = (y0 + y1) // 2
        base_bgr = cv2.cvtColor(np.array(base.convert("RGB")), cv2.COLOR_RGB2BGR)
        patch_bgr = cv2.cvtColor(np.array(patch.convert("RGB")), cv2.COLOR_RGB2BGR)
        mask_np = np.array(raw_mask)
        clone_flag = cv2.MIXED_CLONE if mode == "mixed" else cv2.NORMAL_CLONE
        blended_bgr = cv2.seamlessClone(patch_bgr, base_bgr, mask_np, (cx, cy), clone_flag)
        blended_rgb = Image.fromarray(cv2.cvtColor(blended_bgr, cv2.COLOR_BGR2RGB))
        out_a = ImageChops.lighter(base.getchannel("A"), ImageChops.darker(patch.getchannel("A"), raw_mask))
        br, bg, bb_ch = blended_rgb.split()
        return Image.merge("RGBA", (br, bg, bb_ch, out_a)), "poisson_cv2"

    # Pure-Pillow fallback: erode/blur strictly inside the patch mask for smooth boundary fade
    if feather_px > 0:
        k = max(3, feather_px | 1)
        eroded = raw_mask.filter(ImageFilter.MinFilter(k))
        soft_mask = ImageChops.darker(eroded.filter(ImageFilter.GaussianBlur(radius=feather_px * 0.5)), raw_mask)
    else:
        soft_mask = raw_mask

    pr, pg, pb, pa = patch.split()
    eff_a = ImageChops.multiply(pa, soft_mask)
    return Image.alpha_composite(base, Image.merge("RGBA", (pr, pg, pb, eff_a))), "feather_pillow"


# ---------------------------------------------------------------------------
# 3. Built-in Self-Test (`python -X utf8 scripts/layer_repair.py --self-test`)
# ---------------------------------------------------------------------------

def _run_self_test():
    # 1) extend_backing_behind: grows strictly inside occluder
    layer = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
    occ = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
    ImageDraw.Draw(layer).rectangle((10, 20, 29, 40), fill=(80, 140, 220, 255))
    ImageDraw.Draw(occ).rectangle((25, 15, 50, 45), fill=(240, 240, 240, 255))
    ext = extend_backing_behind(layer, occ, pad_px=12, direction="right")
    assert ext.getpixel((38, 30))[3] == 255, "Backing should extend into occluder"
    assert ext.getpixel((38, 10))[3] == 0, "Backing must not spill outside occluder"
    assert ext.getpixel((55, 30))[3] == 0, "Backing must stay within occluder right edge"

    # 2) patch_missing_from_master: fills only missing hole and respects skip_color_fn
    master = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
    ImageDraw.Draw(master).rectangle((10, 10, 50, 50), fill=(230, 230, 230, 255))
    ImageDraw.Draw(master).rectangle((30, 25, 40, 35), fill=(40, 120, 240, 255))  # blue region to skip
    assembled = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
    ImageDraw.Draw(assembled).rectangle((10, 10, 24, 50), fill=(230, 230, 230, 255))
    patched = patch_missing_from_master(
        assembled,
        master,
        assembled,
        roi=(20, 15, 45, 45),
        feather=0.0,
        skip_color_fn=lambda r, g, b: (b - r) > 40,
    )
    assert patched.getpixel((27, 20))[3] == 255, "Missing gray pixel should be patched"
    assert patched.getpixel((35, 30))[3] == 0, "Blue pixel should be skipped by skip_color_fn"

    # 3) decontaminate_fringe: recovers dark ink from white-blended semi-transparent edge
    fringe = Image.new("RGBA", (16, 16), (0, 0, 0, 0))
    # 50% alpha black (20,20,20) over white (255,255,255) -> ~(138, 138, 138, 128)
    fringe.putpixel((8, 8), (138, 138, 138, 128))
    clean = decontaminate_fringe(fringe, bg_rgb=(255, 255, 255))
    cr, cg, cb, ca = clean.getpixel((8, 8))
    assert ca == 128 and cr < 30 and cg < 30 and cb < 30, f"Unexpected decontaminated pixel: {(cr, cg, cb, ca)}"

    # 4) seamless_blend_patch: works with either cv2 or Pillow fallback
    base = Image.new("RGBA", (64, 64), (120, 125, 130, 255))
    patch = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
    ImageDraw.Draw(patch).rectangle((20, 20, 44, 44), fill=(180, 185, 190, 255))
    blended, backend = seamless_blend_patch(base, patch, feather_px=4)
    assert blended.getpixel((32, 32))[0] > 150, "Center of patch should blend onto base"
    assert backend in ("poisson_cv2", "feather_pillow"), f"Unexpected backend: {backend}"

    print(f"[layer_repair self-test PASS] backend={backend} (HAS_CV2={HAS_CV2})")


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="Shared RGBA layer repair utilities.")
    parser.add_argument("--self-test", action="store_true", help="Run built-in unit self-tests.")
    args = parser.parse_args()
    if args.self_test:
        _run_self_test()
    else:
        parser.print_help()

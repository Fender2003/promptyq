#!/usr/bin/env python3
"""Pure-Python Q-Aperture macOS AppIcon generator (zero external dependencies).

Renders the Option 1 Q-Aperture squircle icon using exact signed-distance-field
analytical anti-aliasing (Python 3.10+ stdlib only: math, struct, zlib) and
packages a valid macOS `.icns` container with PNG-encoded icon chunks:
  icp4 (16x16), icp5 (32x32), icp6 (64x64), ic07 (128x128),
  ic08 (256x256), ic09 (512x512), ic10 (1024x1024).

Usage:
  python3 scripts/generate_app_icon.py --out macos-mini/AppIcon.icns
  python3 scripts/generate_app_icon.py --out macos-mini/AppIcon.icns --png icon.png --size 512
"""
from __future__ import annotations

import argparse
import math
import struct
import zlib
from pathlib import Path
from typing import List, Tuple

# Midnight-Blue Q-Aperture palette (RGB)
BG_TOP: Tuple[float, float, float] = (0x10, 0x1A, 0x30)        # #101A30
BG_BOTTOM: Tuple[float, float, float] = (0x0A, 0x11, 0x20)     # #0A1120
BORDER_TOP: Tuple[float, float, float] = (0x26, 0x3B, 0x5E)    # #263B5E subtle blue-slate rim
BORDER_BOT: Tuple[float, float, float] = (0x1A, 0x2B, 0x47)    # deeper midnight-slate rim
Q_FRAME_RGB: Tuple[float, float, float] = (0xEC, 0xF2, 0xFC)   # #ECF2FC crisp ice-white
CUT_RGB: Tuple[float, float, float] = (0x5D, 0x92, 0xDC)       # #5D92DC refined muted cobalt blue
DOT_RGB: Tuple[float, float, float] = (0x4E, 0xA8, 0x85)       # #4EA885 restrained sage green

ICNS_CHUNKS: Tuple[Tuple[bytes, int], ...] = (
    (b"icp4", 16),
    (b"icp5", 32),
    (b"icp6", 64),
    (b"ic07", 128),
    (b"ic08", 256),
    (b"ic09", 512),
    (b"ic10", 1024),
)


def _clamp01(v: float) -> float:
    if v <= 0.0:
        return 0.0
    if v >= 1.0:
        return 1.0
    return v


def _sd_round_box(px: float, py: float, bx: float, by: float, r: float) -> float:
    qx = abs(px) - bx + r
    qy = abs(py) - by + r
    mx = qx if qx > 0.0 else 0.0
    my = qy if qy > 0.0 else 0.0
    outer = math.hypot(mx, my)
    inner = qx if qx > qy else qy
    if inner > 0.0:
        inner = 0.0
    return outer + inner - r


def _sd_segment(px: float, py: float, ax: float, ay: float, bx: float, by: float) -> float:
    pax = px - ax
    pay = py - ay
    bax = bx - ax
    bay = by - ay
    denom = bax * bax + bay * bay
    h = (pax * bax + pay * bay) / denom if denom > 0.0 else 0.0
    if h < 0.0:
        h = 0.0
    elif h > 1.0:
        h = 1.0
    return math.hypot(pax - bax * h, pay - bay * h)


def _encode_png_rgba(width: int, height: int, rows: List[bytes]) -> bytes:
    """Encode RGBA scanlines (each prefixed with PNG filter byte 0) into a valid PNG."""
    sig = b"\x89PNG\r\n\x1a\n"

    def _chunk(ctype: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(ctype + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + ctype + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    raw = b"".join(rows)
    idat = zlib.compress(raw, level=9)
    return sig + _chunk(b"IHDR", ihdr) + _chunk(b"IDAT", idat) + _chunk(b"IEND", b"")


def render_q_aperture_png(size: int) -> bytes:
    """Render an exact anti-aliased RGBA PNG of the Option 1 Q-Aperture icon."""
    if size < 8 or size > 4096:
        raise ValueError(f"Unsupported icon size: {size}")

    inv_size = 1.0 / float(size)
    # Anti-aliasing transition width in normalized canvas units (~1.15 pixels)
    aa = 1.15 * inv_size

    # macOS Big Sur / Sonoma squircle geometry (centered ~80.5% of canvas)
    sq_half = 0.402
    sq_rad = 0.178
    border_w = max(0.011, 1.35 * inv_size)

    # Geometric Q rounded-square frame geometry
    # Slight optical shift (-0.008, -0.008) balances the bottom-right 45° calibration tail
    q_cx = -0.008
    q_cy = -0.008
    q_half = 0.202
    q_rad = 0.068
    q_stroke_half = max(0.031, 0.65 * inv_size)

    # 45° calibration cut segment (bottom-right quadrant) + aperture clearance channel
    cut_a = 0.062
    cut_b = 0.256
    cut_half = max(0.0285, 0.55 * inv_size)
    # Gap carved cleanly out of the Q frame around the 45° cut
    gap_half = cut_half + max(0.017, 0.5 * inv_size)

    # Subtle sage-green signal dot centered in the aperture
    dot_r = max(0.045, 0.75 * inv_size)
    glow_r = 0.135

    # Precompute integer bounding boxes for fast scanline skipping
    sq_edge_pad = sq_half + aa * 2.0
    glyph_min_x = q_cx - q_half - q_stroke_half - aa * 2.0
    glyph_max_x = cut_b + cut_half + aa * 2.0
    glyph_min_y = q_cy - q_half - q_stroke_half - aa * 2.0
    glyph_max_y = cut_b + cut_half + aa * 2.0

    x_coords = [(px + 0.5) * inv_size - 0.5 for px in range(size)]
    zero_row = b"\x00" + (b"\x00\x00\x00\x00" * size)

    # Local bindings for tight inner loop speed
    hypot = math.hypot
    bg_tr, bg_tg, bg_tb = BG_TOP
    bg_br, bg_bg, bg_bb = BG_BOTTOM
    bd_tr, bd_tg, bd_tb = BORDER_TOP
    bd_br, bd_bg, bd_bb = BORDER_BOT
    qr, qg, qb = Q_FRAME_RGB
    cr, cg, cb = CUT_RGB
    dr, dg, db = DOT_RGB

    sq_inner_x_limit = sq_half - sq_rad - border_w - aa * 2.0
    sq_inner_y_limit = sq_half - sq_rad - border_w - aa * 2.0

    rows: List[bytes] = []
    for py in range(size):
        y = (py + 0.5) * inv_size - 0.5
        abs_y = abs(y)
        if abs_y > sq_edge_pad:
            rows.append(zero_row)
            continue

        # Vertical gradient factor t in [0, 1] across the squircle
        t = (y + sq_half) / (2.0 * sq_half)
        if t < 0.0:
            t = 0.0
        elif t > 1.0:
            t = 1.0
        inv_t = 1.0 - t

        base_r = bg_tr * inv_t + bg_br * t
        base_g = bg_tg * inv_t + bg_bg * t
        base_b = bg_tb * inv_t + bg_bb * t

        rim_r = bd_tr * inv_t + bd_br * t
        rim_g = bd_tg * inv_t + bd_bg * t
        rim_b = bd_tb * inv_t + bd_bb * t

        # Pre-packed pure interior background pixel for flat spans
        flat_px = bytes((
            int(base_r + 0.5),
            int(base_g + 0.5),
            int(base_b + 0.5),
            255,
        ))

        in_glyph_y = glyph_min_y <= y <= glyph_max_y
        in_flat_y = abs_y <= sq_inner_y_limit
        row = bytearray(1 + size * 4)  # leading 0 = PNG filter None
        qy_sq = abs_y - sq_half + sq_rad
        my_sq = qy_sq if qy_sq > 0.0 else 0.0

        # Precompute y offsets for Q & dot
        dy_q = y - q_cy
        abs_dy_q = abs(dy_q)
        qy_q = abs_dy_q - q_half + q_rad
        my_q = qy_q if qy_q > 0.0 else 0.0

        px = 0
        while px < size:
            x = x_coords[px]
            abs_x = -x if x < 0.0 else x

            # Outside squircle bounding box -> transparent
            if abs_x > sq_edge_pad:
                px += 1
                continue

            # Fast path: strictly inside squircle interior and outside glyph bounding box
            if in_flat_y and abs_x <= sq_inner_x_limit and not (in_glyph_y and glyph_min_x <= x <= glyph_max_x):
                off = 1 + px * 4
                row[off:off + 4] = flat_px
                px += 1
                continue

            # Evaluate squircle SDF inline
            qx_sq = abs_x - sq_half + sq_rad
            mx_sq = qx_sq if qx_sq > 0.0 else 0.0
            in_sq = qx_sq if qx_sq > qy_sq else qy_sq
            if in_sq > 0.0:
                in_sq = 0.0
            d_sq = hypot(mx_sq, my_sq) + in_sq - sq_rad

            if d_sq > aa:
                px += 1
                continue

            # Squircle coverage
            sq_alpha = _clamp01(0.5 - d_sq / aa)

            # Start with vertical graphite gradient
            r_col = base_r
            g_col = base_g
            b_col = base_b

            # Subtle inner specular sheen near top edge of squircle
            if y < -0.20:
                sheen = _clamp01((-0.20 - y) / 0.22) * 0.055
                r_col += (255.0 - r_col) * sheen
                g_col += (255.0 - g_col) * sheen
                b_col += (255.0 - b_col) * sheen

            # Crisp subtle squircle border (inner stroke along d_sq in [-border_w, 0])
            d_border = abs(d_sq + border_w * 0.5) - border_w * 0.5
            if d_border < aa:
                ba = _clamp01(0.5 - d_border / aa) * (0.78 * inv_t + 0.56 * t)
                inv_ba = 1.0 - ba
                r_col = r_col * inv_ba + rim_r * ba
                g_col = g_col * inv_ba + rim_g * ba
                b_col = b_col * inv_ba + rim_b * ba

            if in_glyph_y and glyph_min_x <= x <= glyph_max_x:
                dx_q = x - q_cx

                # 1. Soft sage-green ambient glow inside the aperture
                dist_dot = hypot(dx_q, dy_q)
                if dist_dot < glow_r:
                    g_fac = 1.0 - dist_dot / glow_r
                    glow_a = g_fac * g_fac * 0.14
                    inv_ga = 1.0 - glow_a
                    r_col = r_col * inv_ga + dr * glow_a
                    g_col = g_col * inv_ga + dg * glow_a
                    b_col = b_col * inv_ga + db * glow_a

                # 2. Geometric Q rounded-square frame (#ECF2FC)
                abs_dx_q = -dx_q if dx_q < 0.0 else dx_q
                qx_q = abs_dx_q - q_half + q_rad
                mx_q = qx_q if qx_q > 0.0 else 0.0
                in_q = qx_q if qx_q > qy_q else qy_q
                if in_q > 0.0:
                    in_q = 0.0
                d_q_ring = abs(hypot(mx_q, my_q) + in_q - q_rad) - q_stroke_half

                # 45° calibration cut SDF (capsule along diagonal in bottom-right quadrant)
                d_cut_seg = _sd_segment(x, y, cut_a, cut_a, cut_b, cut_b)
                d_cut = d_cut_seg - cut_half

                # Carve crisp 45° aperture notch out of the Q frame around the calibration cut
                # Use perpendicular distance to diagonal + forward half-plane for crisp mitered cut ends
                d_gap_channel = d_cut_seg - gap_half
                # Smoothly subtract gap_channel from Q ring
                d_q_carved = d_q_ring if d_q_ring > -d_gap_channel else -d_gap_channel

                if d_q_carved < aa:
                    qa = _clamp01(0.5 - d_q_carved / aa)
                    inv_qa = 1.0 - qa
                    r_col = r_col * inv_qa + qr * qa
                    g_col = g_col * inv_qa + qg * qa
                    b_col = b_col * inv_qa + qb * qa

                # 3. 45° calibration cut (#5D92DC)
                # Chamfered/crisp rounded-cap diagonal bar
                if d_cut < aa:
                    ca = _clamp01(0.5 - d_cut / aa)
                    inv_ca = 1.0 - ca
                    r_col = r_col * inv_ca + cr * ca
                    g_col = g_col * inv_ca + cg * ca
                    b_col = b_col * inv_ca + cb * ca

                # 4. Subtle sage-green signal dot (#4EA885)
                d_dot = dist_dot - dot_r
                if d_dot < aa:
                    da = _clamp01(0.5 - d_dot / aa)
                    inv_da = 1.0 - da
                    r_col = r_col * inv_da + dr * da
                    g_col = g_col * inv_da + dg * da
                    b_col = b_col * inv_da + db * da

            off = 1 + px * 4
            row[off] = int(r_col + 0.5)
            row[off + 1] = int(g_col + 0.5)
            row[off + 2] = int(b_col + 0.5)
            row[off + 3] = int(sq_alpha * 255.0 + 0.5)
            px += 1

        rows.append(bytes(row))

    return _encode_png_rgba(size, size, rows)


def build_icns(png_chunks: List[Tuple[bytes, bytes]]) -> bytes:
    """Package PNG-encoded icon chunks into a valid macOS `.icns` container."""
    body_parts: List[bytes] = []
    for chunk_type, png_bytes in png_chunks:
        if len(chunk_type) != 4:
            raise ValueError(f"ICNS chunk type must be 4 bytes, got {chunk_type!r}")
        body_parts.append(chunk_type + struct.pack(">I", 8 + len(png_bytes)) + png_bytes)
    body = b"".join(body_parts)
    return b"icns" + struct.pack(">I", 8 + len(body)) + body


def generate_app_icon(
    out_icns: Path,
    *,
    png_out: Path | None = None,
    png_size: int = 512,
) -> None:
    """Generate `AppIcon.icns` (and optionally a standalone PNG)."""
    chunks: List[Tuple[bytes, bytes]] = []
    cached_pngs: dict[int, bytes] = {}
    for chunk_type, size in ICNS_CHUNKS:
        png_bytes = render_q_aperture_png(size)
        cached_pngs[size] = png_bytes
        chunks.append((chunk_type, png_bytes))

    icns_bytes = build_icns(chunks)
    out_icns.parent.mkdir(parents=True, exist_ok=True)
    out_icns.write_bytes(icns_bytes)

    if png_out is not None:
        png_bytes = cached_pngs.get(png_size)
        if png_bytes is None:
            png_bytes = render_q_aperture_png(png_size)
        png_out.parent.mkdir(parents=True, exist_ok=True)
        png_out.write_bytes(png_bytes)


def main(argv: List[str] | None = None) -> int:
    default_out = Path(__file__).resolve().parent.parent / "macos-mini" / "AppIcon.icns"
    parser = argparse.ArgumentParser(
        description="Generate PromptyQ Option 1 Q-Aperture macOS AppIcon.icns (pure Python stdlib)."
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=default_out,
        help=f"Output .icns path (default: {default_out})",
    )
    parser.add_argument(
        "--png",
        type=Path,
        default=None,
        help="Optional output PNG path.",
    )
    parser.add_argument(
        "--size",
        type=int,
        default=512,
        help="Size in pixels for optional --png output (default: 512).",
    )
    args = parser.parse_args(argv)
    generate_app_icon(args.out, png_out=args.png, png_size=args.size)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
"""Create an optimized WebP theme preset for Codex Dream Studio from any image.

Usage:
    uv run --no-project --with pillow python scripts/add-preset.py <image_path> \
        [--id my-theme] [--name "My Theme"] [--mode dark|light] [--safe left|center|right] \
        [--focus-x 50] [--focus-y 32] [--activate] [--auto-upscale] [--json]
"""

from __future__ import annotations

import argparse
import colorsys
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from PIL import Image, ImageOps


THEME_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_PRESETS_DIR = THEME_ROOT / "presets"
CONFIG_PATH = THEME_ROOT / "config.json"
REALESRGAN_BIN = "realesrgan-ncnn-vulkan.exe" if os.name == "nt" else "realesrgan-ncnn-vulkan"


def resolve_realesrgan_exe(cli_dir: str | None = None) -> Path | None:
    candidates: list[tuple[str, bool]] = []
    if cli_dir:
        candidates.append((cli_dir, False))
    if CONFIG_PATH.is_file():
        try:
            cfg = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
            if isinstance(cfg.get("realesrganDir"), str) and cfg["realesrganDir"].strip():
                candidates.append((cfg["realesrganDir"].strip(), True))
        except Exception:
            pass
    for env_key in ("DREAM_STUDIO_REALESRGAN_DIR", "REALESRGAN_DIR"):
        val = os.environ.get(env_key, "").strip()
        if val:
            candidates.append((val, False))
    candidates.append((str(THEME_ROOT / "tools" / "realesrgan"), False))
    candidates.append((str(THEME_ROOT.parent / "tools" / "realesrgan"), False))

    for entry, rel_to_root in candidates:
        cleaned = entry.strip().strip('"').strip("'")
        if not cleaned:
            continue
        p = Path(cleaned).expanduser()
        if rel_to_root and not p.is_absolute():
            p = THEME_ROOT / p
        exe = p if p.name.lower() == REALESRGAN_BIN.lower() else p / REALESRGAN_BIN
        if exe.is_file():
            return exe.resolve()

    found = shutil.which(REALESRGAN_BIN) or shutil.which("realesrgan-ncnn-vulkan")
    return Path(found).resolve() if found else None


def slugify(text: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")[:48]
    return slug or "custom-theme"


def rgb_to_hex(r: float, g: float, b: float) -> str:
    return "#{:02x}{:02x}{:02x}".format(
        max(0, min(255, round(r))),
        max(0, min(255, round(g))),
        max(0, min(255, round(b))),
    )


def hsl_to_hex(h: float, s: float, l: float) -> str:
    r, g, b = colorsys.hls_to_rgb((h % 360.0) / 360.0, l, s)
    return rgb_to_hex(r * 255, g * 255, b * 255)


def rgba_from_hex(hex_str: str, alpha: float) -> str:
    h = hex_str.lstrip("#")
    r, g, b = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
    return f"rgba({r}, {g}, {b}, {alpha:.2f})"


def relative_luminance(hex_str: str) -> float:
    h = hex_str.lstrip("#")
    vals = [int(h[i : i + 2], 16) / 255.0 for i in (0, 2, 4)]
    lin = [v / 12.92 if v <= 0.03928 else ((v + 0.055) / 1.055) ** 2.4 for v in vals]
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]


def extract_palette(img: Image.Image, mode: str) -> tuple[dict, dict]:
    sample = img.convert("RGB").resize((96, 64), Image.Resampling.BILINEAR)
    bins = 36
    buckets = [{"w": 0.0, "cos": 0.0, "sin": 0.0, "s": 0.0} for _ in range(bins)]
    dark_rgb = [0.0, 0.0, 0.0]
    dark_n = 0
    all_rgb = [0.0, 0.0, 0.0]
    all_n = 0

    pixels = sample.get_flattened_data() if hasattr(sample, "get_flattened_data") else sample.getdata()
    for r, g, b in pixels:
        all_n += 1
        all_rgb[0] += r
        all_rgb[1] += g
        all_rgb[2] += b
        h, l, s = colorsys.rgb_to_hls(r / 255.0, g / 255.0, b / 255.0)
        h_deg = h * 360.0
        if l < 0.30:
            dark_n += 1
            dark_rgb[0] += r
            dark_rgb[1] += g
            dark_rgb[2] += b
        if s >= 0.28 and 0.22 <= l <= 0.86:
            idx = int(h_deg // (360.0 / bins)) % bins
            w = (s * s) * (1.0 - abs(2.0 * l - 1.0) * 0.72)
            rad = math.radians(h_deg)
            buckets[idx]["w"] += w
            buckets[idx]["cos"] += math.cos(rad) * w
            buckets[idx]["sin"] += math.sin(rad) * w
            buckets[idx]["s"] += s * w

    smoothed = []
    for i in range(bins):
        cur, prev_b, next_b = buckets[i], buckets[(i - 1) % bins], buckets[(i + 1) % bins]
        tw = cur["w"] + 0.45 * (prev_b["w"] + next_b["w"])
        if tw <= 0:
            continue
        cs = cur["cos"] + 0.45 * (prev_b["cos"] + next_b["cos"])
        sn = cur["sin"] + 0.45 * (prev_b["sin"] + next_b["sin"])
        ss = cur["s"] + 0.45 * (prev_b["s"] + next_b["s"])
        hue = (math.degrees(math.atan2(sn, cs)) + 360.0) % 360.0
        smoothed.append({"w": tw, "hue": hue, "sat": ss / tw})
    smoothed.sort(key=lambda x: x["w"], reverse=True)

    if smoothed:
        p_hue = smoothed[0]["hue"]
        p_sat = max(0.68, min(0.92, smoothed[0]["sat"] * 1.12))
    else:
        p_hue, p_sat = 32.0, 0.82

    cool_mood = 165.0 <= p_hue <= 325.0
    s_hue = (p_hue + 306.0) % 360.0 if cool_mood else (p_hue + 26.0) % 360.0
    s_sat = max(0.64, p_sat * 0.94)
    for bk in smoothed[1:]:
        diff = min(abs(bk["hue"] - p_hue), 360.0 - abs(bk["hue"] - p_hue))
        if diff >= 34.0 and bk["w"] >= smoothed[0]["w"] * 0.12:
            s_hue = bk["hue"]
            s_sat = max(0.62, min(0.90, bk["sat"] * 1.08))
            break

    base_r, base_g, base_b = (
        [c / dark_n for c in dark_rgb] if dark_n > 30 else [c / max(1, all_n) for c in all_rgb]
    )
    bh, _, bs = colorsys.rgb_to_hls(base_r / 255.0, base_g / 255.0, base_b / 255.0)
    base_hue = bh * 360.0 if bs > 0.08 else p_hue

    is_light = mode == "light"
    primary = hsl_to_hex(p_hue, p_sat, 0.44 if is_light else 0.69)
    secondary = hsl_to_hex(s_hue, s_sat, 0.48 if is_light else 0.67)
    cool = hsl_to_hex(196.0 if cool_mood else 206.0, 0.88, 0.42 if is_light else 0.72)
    primary_fg = ("#090e1c" if cool_mood else "#170e0a") if relative_luminance(primary) > 0.32 else "#f8f9ff"
    hi_tint = "220, 234, 255" if cool_mood else "255, 234, 214"

    if is_light:
        palette = {
            "background": hsl_to_hex(base_hue, 0.24, 0.94),
            "shell": hsl_to_hex(base_hue, 0.26, 0.91),
            "sidebar": hsl_to_hex(base_hue, 0.26, 0.91),
            "card": hsl_to_hex(base_hue, 0.28, 0.97),
            "onyxFrame": hsl_to_hex(base_hue, 0.26, 0.91),
            "onyxWell": hsl_to_hex(base_hue, 0.24, 0.89),
            "onyxRaised": hsl_to_hex(base_hue, 0.20, 0.985),
            "onyxSelected": hsl_to_hex(p_hue, 0.36, 0.88),
            "onyxKey": hsl_to_hex(base_hue, 0.20, 0.985),
            "foreground": hsl_to_hex(base_hue, 0.20, 0.16),
            "secondaryForeground": hsl_to_hex(base_hue, 0.16, 0.30),
            "mutedForeground": hsl_to_hex(base_hue, 0.14, 0.44),
            "placeholder": hsl_to_hex(base_hue, 0.14, 0.48),
            "primary": primary,
            "primaryForeground": primary_fg,
            "accentSecondary": secondary,
            "accentCool": cool,
            "link": primary,
            "border": rgba_from_hex(primary, 0.22),
            "cardBorder": rgba_from_hex(primary, 0.18),
            "cardEdge": rgba_from_hex(primary, 0.24),
            "glassBorder": rgba_from_hex(primary, 0.22),
            "glassHighlight": "rgba(255, 255, 255, 0.72)",
            "homeGlow": rgba_from_hex(primary, 0.18),
            "sashLine": rgba_from_hex(primary, 0.46),
            "sashGlow": rgba_from_hex(secondary, 0.22),
            "codeForeground": primary,
        }
        syntax = {
            "defaultFg": "#24222c",
            "comment": "#756f82",
            "keyword": "#2368b8",
            "string": "#2c7e52",
            "function": primary,
            "property": secondary,
            "number": "#7a49b5",
            "className": "#9a5b1e",
            "operator": "#4c4658",
        }
        return palette, syntax

    fn_col = hsl_to_hex(p_hue, 0.90, 0.75)
    palette = {
        "background": hsl_to_hex(base_hue, 0.34, 0.06),
        "shell": hsl_to_hex(base_hue, 0.32, 0.088),
        "sidebar": hsl_to_hex(base_hue, 0.32, 0.095),
        "card": hsl_to_hex(base_hue, 0.30, 0.125),
        "onyxFrame": hsl_to_hex(base_hue, 0.32, 0.088),
        "onyxWell": hsl_to_hex(base_hue, 0.34, 0.072),
        "onyxRaised": hsl_to_hex(base_hue, 0.28, 0.148),
        "onyxSelected": hsl_to_hex(p_hue, 0.32, 0.185),
        "onyxKey": hsl_to_hex(base_hue, 0.26, 0.185),
        "foreground": hsl_to_hex(base_hue if cool_mood else p_hue, 0.34, 0.95),
        "secondaryForeground": hsl_to_hex(base_hue, 0.22, 0.82),
        "mutedForeground": hsl_to_hex(base_hue, 0.18, 0.63),
        "placeholder": hsl_to_hex(base_hue, 0.15, 0.49),
        "primary": primary,
        "primaryForeground": primary_fg,
        "accentSecondary": secondary,
        "accentCool": cool,
        "link": hsl_to_hex(p_hue, min(0.95, p_sat), 0.76),
        "border": rgba_from_hex(primary, 0.18),
        "cardBorder": f"rgba({hi_tint}, 0.11)",
        "cardEdge": rgba_from_hex(primary, 0.22),
        "glassBorder": rgba_from_hex(primary, 0.21),
        "glassHighlight": f"rgba({hi_tint}, 0.09)",
        "homeGlow": rgba_from_hex(primary, 0.21),
        "sashLine": rgba_from_hex(primary, 0.52),
        "sashGlow": rgba_from_hex(secondary, 0.26),
        "codeForeground": fn_col,
    }
    syntax = {
        "defaultFg": palette["foreground"],
        "comment": palette["mutedForeground"],
        "keyword": cool,
        "string": "#8ee6b8" if cool_mood else "#a8df8e",
        "function": fn_col,
        "property": secondary,
        "number": "#f7ca72" if cool_mood else "#c59bff",
        "className": hsl_to_hex(258.0, 0.88, 0.81) if cool_mood else hsl_to_hex((p_hue + 16.0) % 360.0, 0.88, 0.77),
        "operator": "#cbd5f0" if cool_mood else "#e3c8d8",
    }
    return palette, syntax


def maybe_upscale(src: Path, realesrgan_dir: str | None = None) -> Path | None:
    exe = resolve_realesrgan_exe(realesrgan_dir)
    if exe is None:
        return None
    tmp_out = Path(tempfile.gettempdir()) / f"codex-dream-up-{os.getpid()}.png"
    try:
        res = subprocess.run(
            [str(exe), "-i", str(src), "-o", str(tmp_out), "-n", "realesrgan-x4plus-anime", "-f", "png"],
            cwd=str(exe.parent),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=60,
            check=False,
        )
        if res.returncode == 0 and tmp_out.is_file():
            return tmp_out
    except Exception:
        pass
    try:
        tmp_out.unlink(missing_ok=True)
    except Exception:
        pass
    return None


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8")
        except Exception:
            pass
    parser = argparse.ArgumentParser(description="Add a new WebP artwork preset to Codex Dream Studio.")
    parser.add_argument("image", help="Path to source image (PNG/JPG/WebP)")
    parser.add_argument("--id", help="Custom preset slug ID")
    parser.add_argument("--name", help="Display name for the theme")
    parser.add_argument("--subtitle", help="Subtitle text")
    parser.add_argument("--source-artwork", help="Original source artwork path recorded in theme.json")
    parser.add_argument("--presets-dir", help="Target presets directory override")
    parser.add_argument("--mode", choices=["dark", "light"], default="dark")
    parser.add_argument("--safe", choices=["left", "center", "right"], default="center")
    parser.add_argument("--focus-x", type=int, default=50)
    parser.add_argument("--focus-y", type=int, default=32)
    parser.add_argument("--auto-upscale", action="store_true", help="Upscale <1600px images via optional Real-ESRGAN")
    parser.add_argument("--realesrgan-dir", help="Optional directory containing realesrgan-ncnn-vulkan")
    parser.add_argument("--activate", action="store_true", help="Set as activePreset in config.json")
    parser.add_argument("--json", action="store_true", help="Print created manifest JSON on stdout")
    args = parser.parse_args()

    src = Path(args.image).expanduser().resolve()
    if not src.is_file():
        print(f"Image not found: {src}", file=sys.stderr)
        return 1

    presets_dir = Path(args.presets_dir).expanduser().resolve() if args.presets_dir else DEFAULT_PRESETS_DIR
    name = args.name or re.sub(r"[-_]+", " ", src.stem).strip().title()
    preset_id = slugify(args.id or name)
    out_dir = presets_dir / preset_id
    out_dir.mkdir(parents=True, exist_ok=True)

    img = ImageOps.exif_transpose(Image.open(src)).convert("RGB")
    w, h = img.size
    upscaled_path = None
    if args.auto_upscale and max(w, h) < 1600:
        upscaled_path = maybe_upscale(src, args.realesrgan_dir)
        if upscaled_path is not None:
            img = ImageOps.exif_transpose(Image.open(upscaled_path)).convert("RGB")
            w, h = img.size

    try:
        if max(w, h) > 2560:
            wall = img.copy()
            wall.thumbnail((2560, 2560), Image.Resampling.LANCZOS)
        else:
            wall = img
        wall_path = out_dir / "wallpaper.webp"
        wall.save(wall_path, "WEBP", quality=92, method=6)

        if max(w, h) > 480:
            thumb = img.copy()
            thumb.thumbnail((480, 480), Image.Resampling.LANCZOS)
        else:
            thumb = img
        thumb_path = out_dir / "thumb.webp"
        thumb.save(thumb_path, "WEBP", quality=85, method=6)

        palette, syntax = extract_palette(img, args.mode)
    finally:
        if upscaled_path is not None:
            try:
                upscaled_path.unlink(missing_ok=True)
            except Exception:
                pass

    source_record = args.source_artwork or str(src)
    subtitle = args.subtitle or (f"{Path(source_record).name} (4K Upscaled)" if upscaled_path else Path(source_record).name)
    manifest = {
        "schemaVersion": 1,
        "id": preset_id,
        "name": name,
        "subtitle": subtitle,
        "mode": args.mode,
        "wallpaper": "wallpaper.webp",
        "thumbnail": "thumb.webp",
        "sourceArtwork": source_record,
        "composition": {
            "focusX": max(0, min(100, args.focus_x)),
            "focusY": max(0, min(100, args.focus_y)),
            "brightness": 0.94,
            "saturation": 1.05,
            "homeScrim": 0.18 if args.mode == "light" else 0.24,
            "chatScrim": 0.62 if args.mode == "light" else 0.68,
            "sidebarOpacity": 0.84 if args.mode == "light" else 0.78,
            "cardOpacity": 0.86 if args.mode == "light" else 0.80,
            "safeSide": args.safe,
        },
        "palette": palette,
        "syntax": syntax,
    }
    tmp_manifest = out_dir / f"theme.json.{os.getpid()}.tmp"
    tmp_manifest.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    tmp_manifest.replace(out_dir / "theme.json")

    if args.activate:
        example_path = THEME_ROOT / "config.example.json"
        if CONFIG_PATH.is_file():
            cfg = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
        elif example_path.is_file():
            cfg = json.loads(example_path.read_text(encoding="utf-8"))
        else:
            cfg = {
                "schemaVersion": 1,
                "enabled": True,
                "activePreset": preset_id,
                "showCornerTrigger": True,
                "cdpPort": 19222,
                "titlesPath": "",
                "galleryRoots": [],
                "realesrganDir": "",
                "overrides": {},
            }
        cfg["activePreset"] = preset_id
        cfg["enabled"] = True
        tmp_cfg = CONFIG_PATH.with_suffix(f".json.{os.getpid()}.tmp")
        tmp_cfg.write_text(json.dumps(cfg, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        tmp_cfg.replace(CONFIG_PATH)

    if args.json:
        print(json.dumps(manifest, ensure_ascii=False))
    else:
        print(f"[OK] Created preset '{preset_id}' ({name})")
        print(f"     Wallpaper : {wall_path} ({wall_path.stat().st_size / 1024:.1f} KB)")
        print(f"     Primary   : {palette['primary']} | Background: {palette['background']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

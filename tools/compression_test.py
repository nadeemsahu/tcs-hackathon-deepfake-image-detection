#!/usr/bin/env python3
"""
WhatsApp Forward Verifier — Compression Robustness Benchmark Tool

Reads ground-truth test images from:
  - test-images/real/   (expected zone: likely_real)
  - test-images/fake/   (expected zone: likely_synthetic)

For each image, creates five WhatsApp-style re-compression variants in memory:
  1. jpeg_q90     (JPEG quality 90)
  2. jpeg_q70     (JPEG quality 70)
  3. jpeg_q50     (JPEG quality 50)
  4. jpeg_q30     (JPEG quality 30)
  5. resize_720px (longest side capped at 720 px, JPEG quality 75)

Each variant is POSTed to {backend_url}/verify, detailed rows are written to
results.csv, and a per-variant summary table (correct / wrong / uncertain /
accuracy excluding uncertain) is printed to stdout.

WARNING — API CALL COST & RATE LIMITS:
  When the backend is running in LLM mode (USE_LLM=1), EVERY (image x variant)
  combination makes a separate vision LLM API call!
  Example: 10 images x 5 variants = 50 LLM API calls.
  Start with Demo Mode (USE_LLM=0) or a tiny test set (2-4 images) and consider
  passing --delay 1.5 when testing against free-tier vision LLM rate limits.
"""

from __future__ import annotations

import argparse
import csv
import io
import sys
import time
from pathlib import Path
from typing import Iterable

import httpx
from PIL import Image, ImageOps

IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}

VARIANTS = [
    ("jpeg_q90", {"quality": 90, "max_side": None}),
    ("jpeg_q70", {"quality": 70, "max_side": None}),
    ("jpeg_q50", {"quality": 50, "max_side": None}),
    ("jpeg_q30", {"quality": 30, "max_side": None}),
    ("resize_720px", {"quality": 75, "max_side": 720}),
]


def iter_test_images(images_dir: Path) -> Iterable[tuple[Path, str]]:
    """Yield (image_path, label) pairs from real/ and fake/ subdirectories."""
    for label in ("real", "fake"):
        subdir = images_dir / label
        if not subdir.is_dir():
            continue
        for path in sorted(subdir.iterdir()):
            if path.is_file() and path.suffix.lower() in IMAGE_EXTENSIONS:
                yield path, label


def encode_variant(img: Image.Image, quality: int, max_side: int | None) -> bytes:
    """Re-encode a PIL Image into RGB JPEG bytes with optional max-dimension downscale."""
    work = ImageOps.exif_transpose(img)
    if work.mode in ("RGBA", "LA") or (work.mode == "P" and "transparency" in work.info):
        rgba = work.convert("RGBA")
        bg = Image.new("RGB", rgba.size, (255, 255, 255))
        bg.paste(rgba, mask=rgba.split()[3])
        rgb = bg
    else:
        rgb = work.convert("RGB")

    if max_side is not None and max(rgb.width, rgb.height) > max_side:
        rgb.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)

    buf = io.BytesIO()
    rgb.save(buf, format="JPEG", quality=quality, optimize=True)
    return buf.getvalue()


def classify_outcome(label: str, zone: str) -> str:
    """Map (ground-truth label, returned zone) into 'correct', 'wrong', or 'uncertain'."""
    if zone == "uncertain":
        return "uncertain"
    expected = "likely_real" if label == "real" else "likely_synthetic"
    return "correct" if zone == expected else "wrong"


def print_summary_table(rows: list[dict[str, str]], variant_names: list[str]) -> None:
    """Print per-variant robustness summary including accuracy excluding uncertain."""
    header = (
        f"{'Variant':<15} | {'Total':>5} | {'Correct':>7} | {'Wrong':>5} | "
        f"{'Uncertain':>9} | {'Errors':>6} | {'Acc (excl. unc.)':>16}"
    )
    divider = "-" * len(header)
    print("\nCompression Robustness Summary")
    print(divider)
    print(header)
    print(divider)

    for variant in variant_names:
        v_rows = [r for r in rows if r["variant"] == variant]
        total = len(v_rows)
        correct = sum(1 for r in v_rows if r["outcome"] == "correct")
        wrong = sum(1 for r in v_rows if r["outcome"] == "wrong")
        uncertain = sum(1 for r in v_rows if r["outcome"] == "uncertain")
        errors = sum(1 for r in v_rows if r["outcome"] == "error")
        decided = correct + wrong
        acc_str = f"{(correct / decided) * 100:.1f}% ({correct}/{decided})" if decided > 0 else "N/A"
        print(
            f"{variant:<15} | {total:>5} | {correct:>7} | {wrong:>5} | "
            f"{uncertain:>9} | {errors:>6} | {acc_str:>16}"
        )

    print(divider)


def main() -> int:
    repo_root = Path(__file__).resolve().parent.parent

    parser = argparse.ArgumentParser(
        description=(
            "Evaluate WhatsApp Forward Verifier across JPEG compression levels (90/70/50/30) "
            "and 720px resizing. Warning: in LLM mode every variant makes an API call."
        )
    )
    parser.add_argument(
        "--url",
        default="http://localhost:8000",
        help="Backend base URL (default: http://localhost:8000)",
    )
    parser.add_argument(
        "--images-dir",
        type=Path,
        default=repo_root / "test-images",
        help="Directory containing real/ and fake/ folders (default: test-images/)",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=repo_root / "results.csv",
        help="Path to write CSV results (default: results.csv)",
    )
    parser.add_argument(
        "--delay",
        type=float,
        default=0.0,
        help="Optional pause in seconds between API requests to respect free-tier rate limits",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=60.0,
        help="Per-request HTTP timeout in seconds (default: 60)",
    )
    args = parser.parse_args()

    base_url = args.url.rstrip("/")
    image_items = list(iter_test_images(args.images_dir))
    if not image_items:
        print(
            f"No test images found under {args.images_dir}/real/ or {args.images_dir}/fake/.\n"
            "Add JPEG/PNG/WebP images to those folders and re-run this script."
        )
        return 0

    total_calls = len(image_items) * len(VARIANTS)
    print(f"Found {len(image_items)} image(s) x {len(VARIANTS)} variants = {total_calls} /verify calls.")

    rows: list[dict[str, str]] = []
    fieldnames = [
        "filename",
        "label",
        "variant",
        "zone",
        "confidence",
        "outcome",
        "mode",
        "model_id",
        "sha256",
        "error",
    ]

    with httpx.Client(timeout=args.timeout) as client:
        try:
            health = client.get(f"{base_url}/health")
            health.raise_for_status()
            health_json = health.json()
            print(f"Backend health OK: mode={health_json.get('mode', 'unknown')}")
        except Exception as exc:
            print(f"ERROR: Could not reach backend at {base_url}/health ({exc})", file=sys.stderr)
            return 1

        call_num = 0
        for img_path, label in image_items:
            with Image.open(img_path) as base_img:
                base_img.load()
                for variant_name, cfg in VARIANTS:
                    call_num += 1
                    variant_bytes = encode_variant(
                        base_img,
                        quality=int(cfg["quality"]),
                        max_side=cfg["max_side"],
                    )
                    filename = f"{img_path.stem}_{variant_name}.jpg"
                    print(
                        f"[{call_num}/{total_calls}] {label}/{img_path.name} ({variant_name})...",
                        end=" ",
                        flush=True,
                    )

                    row = {
                        "filename": img_path.name,
                        "label": label,
                        "variant": variant_name,
                        "zone": "",
                        "confidence": "",
                        "outcome": "error",
                        "mode": "",
                        "model_id": "",
                        "sha256": "",
                        "error": "",
                    }

                    try:
                        resp = client.post(
                            f"{base_url}/verify",
                            files={"file": (filename, variant_bytes, "image/jpeg")},
                            data={"source_url": f"compression-test://{label}/{img_path.name}#{variant_name}"},
                        )
                        if resp.status_code >= 400:
                            row["error"] = f"HTTP {resp.status_code}: {resp.text[:160]}"
                            print(f"ERROR ({resp.status_code})")
                        else:
                            payload = resp.json()
                            zone = str(payload.get("zone", "uncertain"))
                            conf = payload.get("confidence")
                            outcome = classify_outcome(label, zone)
                            row["zone"] = zone
                            row["confidence"] = "" if conf is None else str(conf)
                            row["outcome"] = outcome
                            row["mode"] = str(payload.get("mode", ""))
                            row["model_id"] = str(payload.get("model_id", ""))
                            row["sha256"] = str(payload.get("sha256", ""))
                            print(f"{zone} ({outcome})")
                    except Exception as exc:
                        row["error"] = str(exc)
                        print(f"ERROR ({exc})")

                    rows.append(row)
                    if args.delay > 0 and call_num < total_calls:
                        time.sleep(args.delay)

    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("w", newline="", encoding="utf-8") as fh:
        writer = csv.DictWriter(fh, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(rows)

    print_summary_table(rows, [name for name, _ in VARIANTS])
    print(f"\nDetailed results written to: {args.output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""
WhatsApp Forward Verifier — FastAPI Backend

Privacy & Honesty Design:
- Uploaded images are processed strictly in RAM (io.BytesIO); nothing is written to disk.
- No database, no tracking, no logging of image bytes or user chat content.
- Exposes three-zone verdicts ("likely_real", "uncertain", "likely_synthetic") as
  evidence for human review, never as proof.
- In Demo Mode (USE_LLM unset/0), never fabricates a verdict: returns "uncertain"
  with image dimensions and EXIF presence/absence context.
"""

from __future__ import annotations

import base64
import hashlib
import io
import json
import math
import os
import re
from pathlib import Path
from typing import Any, Literal

import httpx
from dotenv import load_dotenv
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from PIL import Image, ImageOps, UnidentifiedImageError

# Load backend/.env if present without overriding explicitly exported shell env vars.
BACKEND_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = BACKEND_DIR.parent
WEB_INDEX_PATH = PROJECT_ROOT / "web" / "index.html"
load_dotenv(dotenv_path=BACKEND_DIR / ".env", override=False)

VALID_ZONES = {"likely_real", "likely_synthetic", "uncertain"}
MAX_IMAGE_BYTES = 20 * 1024 * 1024  # 20 MB in-memory cap
MAX_LLM_DIMENSION = 2048  # Keeps vision API payloads fast while preserving detail
MAX_REASONS = 5
LLM_TIMEOUT_SECONDS = 45.0

DEFAULT_LLM_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai"
DEFAULT_LLM_MODEL = "gemini-3.5-flash-lite"

# EXIF tag IDs (standard TIFF/EXIF tags)
EXIF_TAG_MAKE = 271
EXIF_TAG_MODEL = 272
EXIF_TAG_SOFTWARE = 305

FORENSIC_SYSTEM_PROMPT = (
    "You are a cautious digital image forensics assistant helping people evaluate "
    "forwarded social media and WhatsApp images for signs of AI generation or visual "
    "manipulation. Your findings are evidence for human review, never proof.\n\n"
    "IMPORTANT CONTEXT ABOUT WHATSAPP FORWARDS:\n"
    "Authentic WhatsApp photos are routinely resized, heavily JPEG-compressed, and "
    "stripped of metadata. Compression blockiness, low resolution, or modest blur "
    "alone is NOT evidence that an image is synthetic.\n\n"
    "INSPECT THESE SPECIFIC VISUAL AREAS:\n"
    "1. Hands and fingers (extra/fused/missing digits, unnatural joints or grip)\n"
    "2. Ears (asymmetry, melted cartilage, earrings merging into skin)\n"
    "3. Teeth (merged, overly uniform, or warped tooth rows)\n"
    "4. Eyes and reflections (mismatched catchlights, irregular pupils/irises, asymmetrical gaze)\n"
    "5. Hair edges (dissolving strands, abrupt cutout halos, impossible hair flow)\n"
    "6. Skin texture (overly plastic/waxy smoothness, repetitive pore patterns, texture seams)\n"
    "7. Jewellery and accessories (broken chains, asymmetric glasses, ornaments fusing into skin)\n"
    "8. Background warping (bent straight lines, impossible geometry, distorted bystanders/objects)\n"
    "9. Text and signage (garbled, gibberish, or warped characters in any script)\n"
    "10. Lighting and shadow consistency (conflicting light directions, missing or impossible shadows)\n"
    "11. Face blending boundaries (jawline/neck color mismatches, sharpness seams, paste halos)\n\n"
    "DECISION RULES:\n"
    "- Return ONLY valid JSON with no markdown fences and no extra text.\n"
    '- Schema: {"zone": "likely_real" | "likely_synthetic" | "uncertain", '
    '"confidence": <float 0.0 to 1.0>, "reasons": ["<concrete visible observation>", ...]}\n'
    '- Give 2 to 4 concrete, specific reasons grounded in what is visible in THIS image. '
    "Never use vague filler statements.\n"
    '- Choose "uncertain" whenever evidence is weak, mixed, ambiguous, or obscured by '
    "heavy compression or low resolution.\n"
    '- Use "likely_synthetic" only when multiple concrete artifacts or one unmistakable '
    "anatomical/structural/text/blending anomaly is clearly visible.\n"
    '- Use "likely_real" only when visual details, lighting, textures, and edges appear '
    "coherently photographic with no convincing synthetic artifacts."
)

FORENSIC_USER_PROMPT = (
    "Analyze this image across hands/fingers, ears, teeth, eyes and reflections, hair edges, "
    "skin texture, jewellery, background warping, text/signage, lighting/shadow consistency, "
    "and face blending boundaries. Return ONLY the JSON object."
)

app = FastAPI(
    title="WhatsApp Forward Verifier API",
    version="1.0.0",
    description=(
        "In-memory image verification backend for WhatsApp Web extension and fallback upload UI."
    ),
)

# Permissive CORS for local development, fallback web UI, and Chrome MV3 extension requests.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


def is_llm_enabled() -> bool:
    """Return True when USE_LLM env flag is truthy."""
    return os.getenv("USE_LLM", "").strip().lower() in {"1", "true", "yes", "on"}


def get_llm_api_key() -> str:
    return os.getenv("LLM_API_KEY", "").strip()


def get_llm_base_url() -> str:
    raw = os.getenv("LLM_BASE_URL", DEFAULT_LLM_BASE_URL).strip()
    return (raw or DEFAULT_LLM_BASE_URL).rstrip("/")


def get_llm_model() -> str:
    raw = os.getenv("LLM_MODEL", DEFAULT_LLM_MODEL).strip()
    return raw or DEFAULT_LLM_MODEL


def current_mode() -> Literal["llm", "model", "demo"]:
    """Report active verification mode ('llm', 'model', or 'demo')."""
    if is_llm_enabled():
        return "llm"
    return "demo"


def _sanitize_exif_value(value: Any) -> str:
    text = str(value).replace("\x00", "").strip()
    text = re.sub(r"\s+", " ", text)
    return text[:48]


def inspect_and_prepare_image(raw_bytes: bytes) -> dict[str, Any]:
    """
    Validate and inspect an uploaded image strictly in memory, then re-encode it to
    RGB JPEG bytes so any input format (PNG, WebP, GIF, BMP, JPEG, etc.) works reliably
    with OpenAI-compatible vision endpoints.
    """
    if not raw_bytes:
        raise HTTPException(status_code=400, detail="Uploaded file is empty.")
    if len(raw_bytes) > MAX_IMAGE_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"Image exceeds the {MAX_IMAGE_BYTES // (1024 * 1024)} MB in-memory limit.",
        )

    sha256_hex = hashlib.sha256(raw_bytes).hexdigest()

    try:
        with Image.open(io.BytesIO(raw_bytes)) as img:
            img.load()
            orig_width, orig_height = img.size
            orig_format = (img.format or "UNKNOWN").upper()

            exif = img.getexif()
            exif_count = len(exif) if exif else 0
            exif_hints: list[str] = []
            if exif_count > 0:
                make = _sanitize_exif_value(exif.get(EXIF_TAG_MAKE, "")) if exif.get(EXIF_TAG_MAKE) else ""
                model = _sanitize_exif_value(exif.get(EXIF_TAG_MODEL, "")) if exif.get(EXIF_TAG_MODEL) else ""
                software = _sanitize_exif_value(exif.get(EXIF_TAG_SOFTWARE, "")) if exif.get(EXIF_TAG_SOFTWARE) else ""
                camera = " ".join(part for part in (make, model) if part).strip()
                if camera:
                    exif_hints.append(camera)
                if software:
                    exif_hints.append(f"software: {software}")

            if exif_count == 0:
                metadata_reason = (
                    f"Image context: {orig_width}x{orig_height} {orig_format}; no EXIF metadata "
                    "(common after WhatsApp compression and forwarding — never proof of manipulation)."
                )
            else:
                hint_suffix = f": {', '.join(exif_hints)}" if exif_hints else ""
                metadata_reason = (
                    f"Image context: {orig_width}x{orig_height} {orig_format}; EXIF metadata present "
                    f"({exif_count} tags{hint_suffix}) — context only, not proof, as EXIF can be stripped or edited."
                )

            # Respect camera orientation tags before sending to the vision model.
            oriented = ImageOps.exif_transpose(img)

            # Flatten transparency onto white and convert to RGB for universal JPEG encoding.
            if oriented.mode in ("RGBA", "LA") or (
                oriented.mode == "P" and "transparency" in oriented.info
            ):
                rgba = oriented.convert("RGBA")
                background = Image.new("RGB", rgba.size, (255, 255, 255))
                background.paste(rgba, mask=rgba.split()[3])
                rgb = background
            else:
                rgb = oriented.convert("RGB")

            if max(rgb.width, rgb.height) > MAX_LLM_DIMENSION:
                rgb.thumbnail((MAX_LLM_DIMENSION, MAX_LLM_DIMENSION), Image.Resampling.LANCZOS)

            out_buf = io.BytesIO()
            rgb.save(out_buf, format="JPEG", quality=90, optimize=True)
            jpeg_bytes = out_buf.getvalue()
    except HTTPException:
        raise
    except (UnidentifiedImageError, OSError, ValueError) as exc:
        raise HTTPException(
            status_code=400,
            detail=f"Could not decode uploaded image ({exc}). Please provide a valid image file.",
        ) from exc

    return {
        "sha256": sha256_hex,
        "width": orig_width,
        "height": orig_height,
        "format": orig_format,
        "exif_present": exif_count > 0,
        "exif_count": exif_count,
        "metadata_reason": metadata_reason,
        "jpeg_bytes": jpeg_bytes,
    }


def _strip_markdown_fences(text: str) -> str:
    """Remove leading/trailing ```json ... ``` or ``` ... ``` markdown code fences."""
    cleaned = text.strip()
    fence_match = re.match(r"^```(?:[a-zA-Z0-9_-]+)?\s*\n?(.*?)\n?\s*```$", cleaned, flags=re.DOTALL)
    if fence_match:
        return fence_match.group(1).strip()
    return cleaned


def _extract_json_object(text: str) -> Any:
    """Parse JSON directly, falling back to the outermost {...} object if extra prose surrounds it."""
    cleaned = _strip_markdown_fences(text)
    try:
        return json.loads(cleaned)
    except json.JSONDecodeError:
        start = cleaned.find("{")
        end = cleaned.rfind("}")
        if start != -1 and end != -1 and end > start:
            return json.loads(cleaned[start : end + 1])
        raise


def _parse_confidence(value: Any) -> float | None:
    """Parse and clamp confidence into [0.0, 1.0], returning None when invalid or absent."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        num = float(value)
    elif isinstance(value, str):
        try:
            num = float(value.strip().rstrip("%"))
        except ValueError:
            return None
        # If a model returns "85%" despite schema instructions, keep clamping strictly to [0, 1]
        # unless the caller literally passed an out-of-range float (handled uniformly by clamping).
    else:
        return None

    if not math.isfinite(num):
        return None
    clamped = max(0.0, min(1.0, num))
    return round(clamped, 4)


def parse_llm_verdict(raw_text: Any) -> dict[str, Any]:
    """
    Defensively parse and normalize raw vision LLM output into:
      {"zone": "likely_real" | "likely_synthetic" | "uncertain",
       "confidence": float in [0.0, 1.0] or None,
       "reasons": list[str] (1..5 items)}

    Never trusts raw model labels or ranges:
    - Strips markdown fences and extra surrounding prose
    - Invalid zones fall back safely to "uncertain"
    - Out-of-range confidences are clamped to [0.0, 1.0]
    - Reasons are deduplicated, trimmed, and capped at 5
    """
    if not isinstance(raw_text, str) or not raw_text.strip():
        return {
            "zone": "uncertain",
            "confidence": None,
            "reasons": [
                "Vision model returned an empty response; treating as uncertain for human review."
            ],
        }

    try:
        parsed = _extract_json_object(raw_text)
    except (json.JSONDecodeError, ValueError):
        return {
            "zone": "uncertain",
            "confidence": None,
            "reasons": [
                "Vision model response could not be parsed as valid JSON; treating as uncertain."
            ],
        }

    if not isinstance(parsed, dict):
        return {
            "zone": "uncertain",
            "confidence": None,
            "reasons": [
                "Vision model returned a non-object JSON payload; treating as uncertain."
            ],
        }

    raw_zone = parsed.get("zone")
    normalized_zone = raw_zone.strip().lower() if isinstance(raw_zone, str) else ""
    zone_was_invalid = normalized_zone not in VALID_ZONES
    zone = "uncertain" if zone_was_invalid else normalized_zone

    confidence = _parse_confidence(parsed.get("confidence"))

    raw_reasons = parsed.get("reasons")
    reasons: list[str] = []
    seen: set[str] = set()
    if isinstance(raw_reasons, str):
        raw_reasons = [raw_reasons]
    if isinstance(raw_reasons, list):
        for item in raw_reasons:
            if not isinstance(item, str):
                continue
            cleaned = re.sub(r"\s+", " ", item).strip()
            if not cleaned:
                continue
            dedupe_key = cleaned.lower()
            if dedupe_key in seen:
                continue
            seen.add(dedupe_key)
            reasons.append(cleaned)
            if len(reasons) >= MAX_REASONS:
                break

    if zone_was_invalid and len(reasons) < MAX_REASONS:
        reasons.append(
            "Model returned an unrecognized verdict category; downgraded safely to uncertain."
        )

    if not reasons:
        reasons = [
            "No concrete visual artifacts were reported; review image context and source manually."
        ]

    return {
        "zone": zone,
        "confidence": confidence,
        "reasons": reasons[:MAX_REASONS],
    }


def _extract_message_content(response_json: dict[str, Any]) -> str:
    """Extract assistant text from an OpenAI-compatible chat completions JSON response."""
    choices = response_json.get("choices")
    if not isinstance(choices, list) or not choices:
        raise HTTPException(
            status_code=502,
            detail="Vision LLM response did not include any choices.",
        )

    message = choices[0].get("message") if isinstance(choices[0], dict) else None
    if not isinstance(message, dict):
        raise HTTPException(
            status_code=502,
            detail="Vision LLM response did not include a valid message object.",
        )

    content = message.get("content", "")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for block in content:
            if isinstance(block, dict) and isinstance(block.get("text"), str):
                parts.append(block["text"])
        return "\n".join(parts)
    return ""


async def call_vision_llm(jpeg_bytes: bytes) -> dict[str, Any]:
    """Call OpenAI-compatible /chat/completions endpoint with the JPEG data URL at temperature 0."""
    api_key = get_llm_api_key()
    if not api_key:
        raise HTTPException(
            status_code=503,
            detail=(
                "USE_LLM=1 is enabled, but LLM_API_KEY is missing. "
                "Add LLM_API_KEY to backend/.env and restart the server, "
                "or set USE_LLM=0 to run in Demo Mode."
            ),
        )

    base_url = get_llm_base_url()
    model = get_llm_model()
    endpoint = f"{base_url}/chat/completions"

    b64_jpeg = base64.b64encode(jpeg_bytes).decode("ascii")
    payload = {
        "model": model,
        "temperature": 0,
        "messages": [
            {"role": "system", "content": FORENSIC_SYSTEM_PROMPT},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": FORENSIC_USER_PROMPT},
                    {
                        "type": "image_url",
                        "image_url": {"url": f"data:image/jpeg;base64,{b64_jpeg}"},
                    },
                ],
            },
        ],
    }

    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
    }

    try:
        async with httpx.AsyncClient(timeout=LLM_TIMEOUT_SECONDS) as client:
            resp = await client.post(endpoint, headers=headers, json=payload)
    except httpx.TimeoutException as exc:
        raise HTTPException(
            status_code=504,
            detail="Vision LLM request timed out. Please retry in a moment.",
        ) from exc
    except httpx.HTTPError as exc:
        raise HTTPException(
            status_code=502,
            detail=f"Could not reach vision LLM endpoint ({type(exc).__name__}). Check network and LLM_BASE_URL.",
        ) from exc

    if resp.status_code >= 400:
        # Never echo Authorization headers or API keys in error details.
        snippet = resp.text.strip().replace("\n", " ")[:240]
        raise HTTPException(
            status_code=502,
            detail=f"Vision LLM API returned HTTP {resp.status_code}: {snippet or 'upstream error'}",
        )

    try:
        data = resp.json()
    except ValueError as exc:
        raise HTTPException(
            status_code=502,
            detail="Vision LLM endpoint returned invalid JSON.",
        ) from exc

    raw_text = _extract_message_content(data)
    verdict = parse_llm_verdict(raw_text)
    verdict["model_id"] = model
    return verdict


@app.get("/", include_in_schema=False)
async def serve_upload_page() -> FileResponse:
    """Serve the fallback drag-and-drop upload page."""
    if not WEB_INDEX_PATH.is_file():
        raise HTTPException(status_code=404, detail="Fallback upload page (web/index.html) not found.")
    return FileResponse(WEB_INDEX_PATH, media_type="text/html; charset=utf-8")


@app.get("/health")
async def health() -> dict[str, str]:
    """Health check endpoint used by the Chrome extension popup and monitoring tools."""
    return {"status": "ok", "mode": current_mode()}


@app.post("/verify")
async def verify_image(
    file: UploadFile = File(...),
    source_url: str = Form(default=""),
) -> dict[str, Any]:
    """
    Verify a single uploaded image in memory.
    Accepts multipart form fields:
      - file: uploaded image file
      - source_url: optional URL context (never fetched by backend)
    """
    raw_bytes = await file.read()
    # Explicitly close UploadFile promptly; image remains strictly in memory.
    await file.close()

    img_info = inspect_and_prepare_image(raw_bytes)
    mode = current_mode()

    if mode == "demo":
        reasons = [
            "Demo Mode is active (USE_LLM is not enabled): returning uncertain rather than inventing a verdict.",
            img_info["metadata_reason"],
            "Set USE_LLM=1 and LLM_API_KEY in backend/.env to run forensic visual artifact analysis.",
        ]
        return {
            "zone": "uncertain",
            "confidence": None,
            "reasons": reasons[:MAX_REASONS],
            "sha256": img_info["sha256"],
            "source_url": source_url,
            "mode": "demo",
            "model_id": "demo",
        }

    llm_verdict = await call_vision_llm(img_info["jpeg_bytes"])
    # Preserve up to 4 forensic LLM observations + 1 metadata/EXIF context line (total <= 5).
    combined_reasons = llm_verdict["reasons"][: MAX_REASONS - 1] + [img_info["metadata_reason"]]

    return {
        "zone": llm_verdict["zone"],
        "confidence": llm_verdict["confidence"],
        "reasons": combined_reasons[:MAX_REASONS],
        "sha256": img_info["sha256"],
        "source_url": source_url,
        "mode": "llm",
        "model_id": llm_verdict["model_id"],
    }

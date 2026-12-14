"""
Automated test suite for WhatsApp Forward Verifier backend.

Covers:
- GET /health and GET / (fallback upload page)
- POST /verify in Demo Mode with freshly generated JPEG, PNG, and EXIF-tagged images
- Defensive LLM JSON parsing (valid JSON, markdown fences, invalid zone,
  out-of-range confidence, >5 reasons cap, malformed text)
- Mocked Vision LLM end-to-end /verify requests without using a real API key
"""

from __future__ import annotations

import hashlib
import io
import json
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi.testclient import TestClient
from PIL import Image

import main as backend


def make_test_image_bytes(
    fmt: str = "JPEG",
    size: tuple[int, int] = (240, 180),
    mode: str = "RGB",
    with_exif: bool = False,
) -> bytes:
    """Create a synthetic in-memory test image using Pillow."""
    color = (42, 160, 115, 220) if mode == "RGBA" else (42, 160, 115)
    img = Image.new(mode, size, color=color)
    buf = io.BytesIO()
    save_kwargs: dict[str, Any] = {"format": fmt}
    if with_exif and fmt == "JPEG":
        exif = img.getexif()
        exif[backend.EXIF_TAG_MAKE] = "TestCam"
        exif[backend.EXIF_TAG_MODEL] = "Model-X"
        save_kwargs["exif"] = exif.tobytes()
    img.save(buf, **save_kwargs)
    return buf.getvalue()


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch) -> TestClient:
    monkeypatch.delenv("USE_LLM", raising=False)
    monkeypatch.delenv("LLM_API_KEY", raising=False)
    return TestClient(backend.app)


def test_health_demo_mode(client: TestClient) -> None:
    resp = client.get("/health")
    assert resp.status_code == 200
    assert resp.json() == {"status": "ok", "mode": "demo"}


def test_root_serves_upload_page(client: TestClient) -> None:
    resp = client.get("/")
    assert resp.status_code == 200
    assert "text/html" in resp.headers.get("content-type", "")
    assert "WhatsApp Forward Verifier" in resp.text
    assert "1080" in resp.text
    assert "1350" in resp.text


def test_verify_demo_mode_jpeg_and_png(client: TestClient) -> None:
    for fmt, mode, mime in (("JPEG", "RGB", "image/jpeg"), ("PNG", "RGBA", "image/png")):
        raw = make_test_image_bytes(fmt=fmt, size=(320, 240), mode=mode)
        expected_sha = hashlib.sha256(raw).hexdigest()

        resp = client.post(
            "/verify",
            files={"file": (f"sample.{fmt.lower()}", raw, mime)},
            data={"source_url": "blob:https://web.whatsapp.com/test-sample"},
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["zone"] == "uncertain"
        assert body["confidence"] is None
        assert body["sha256"] == expected_sha
        assert body["source_url"] == "blob:https://web.whatsapp.com/test-sample"
        assert body["mode"] == "demo"
        assert body["model_id"] == "demo"
        assert isinstance(body["reasons"], list) and len(body["reasons"]) >= 2
        joined = " ".join(body["reasons"]).lower()
        assert "320x240" in joined
        assert "no exif" in joined
        assert "never proof" in joined


def test_verify_reports_exif_as_context_only(client: TestClient) -> None:
    raw = make_test_image_bytes(fmt="JPEG", size=(200, 200), with_exif=True)
    resp = client.post(
        "/verify",
        files={"file": ("camera.jpg", raw, "image/jpeg")},
        data={"source_url": "local://camera.jpg"},
    )
    assert resp.status_code == 200
    joined = " ".join(resp.json()["reasons"])
    assert "EXIF metadata present" in joined
    assert "TestCam Model-X" in joined
    assert "not proof" in joined.lower()


def test_verify_rejects_corrupt_bytes(client: TestClient) -> None:
    resp = client.post(
        "/verify",
        files={"file": ("bad.jpg", b"not-a-valid-image", "image/jpeg")},
        data={"source_url": ""},
    )
    assert resp.status_code == 400


# --- Defensive LLM JSON parsing unit tests ---


def test_parse_llm_verdict_valid_json() -> None:
    raw = json.dumps(
        {
            "zone": "likely_synthetic",
            "confidence": 0.87,
            "reasons": [
                "Left hand shows six merged fingers gripping the cup.",
                "Shop signboard letters in the background are garbled.",
            ],
        }
    )
    parsed = backend.parse_llm_verdict(raw)
    assert parsed["zone"] == "likely_synthetic"
    assert parsed["confidence"] == 0.87
    assert len(parsed["reasons"]) == 2


def test_parse_llm_verdict_fenced_json() -> None:
    raw = (
        "```json\n"
        '{"zone": "likely_real", "confidence": 0.76, "reasons": ["Consistent catchlights in both eyes.", "Natural fabric grain and shadow alignment."]}\n'
        "```"
    )
    parsed = backend.parse_llm_verdict(raw)
    assert parsed["zone"] == "likely_real"
    assert parsed["confidence"] == 0.76
    assert parsed["reasons"] == [
        "Consistent catchlights in both eyes.",
        "Natural fabric grain and shadow alignment.",
    ]


def test_parse_llm_verdict_invalid_zone_downgraded_to_uncertain() -> None:
    raw = json.dumps(
        {
            "zone": "definitely_deepfake",
            "confidence": 0.91,
            "reasons": ["Possible edge halo around chin."],
        }
    )
    parsed = backend.parse_llm_verdict(raw)
    assert parsed["zone"] == "uncertain"
    assert parsed["confidence"] == 0.91
    assert any("unrecognized verdict" in r.lower() for r in parsed["reasons"])


def test_parse_llm_verdict_clamps_out_of_range_confidence() -> None:
    high = backend.parse_llm_verdict(
        json.dumps({"zone": "likely_real", "confidence": 1.85, "reasons": ["Consistent shadows."]})
    )
    assert high["confidence"] == 1.0

    low = backend.parse_llm_verdict(
        json.dumps({"zone": "uncertain", "confidence": -0.4, "reasons": ["Too compressed."]})
    )
    assert low["confidence"] == 0.0

    bad = backend.parse_llm_verdict(
        json.dumps({"zone": "uncertain", "confidence": "not-a-number", "reasons": ["Unclear."]})
    )
    assert bad["confidence"] is None


def test_parse_llm_verdict_caps_reasons_at_five() -> None:
    raw = json.dumps(
        {
            "zone": "likely_synthetic",
            "confidence": 0.82,
            "reasons": [f"Observed artifact #{i}" for i in range(1, 9)],
        }
    )
    parsed = backend.parse_llm_verdict(raw)
    assert len(parsed["reasons"]) == 5
    assert parsed["reasons"][0] == "Observed artifact #1"
    assert parsed["reasons"][-1] == "Observed artifact #5"


def test_parse_llm_verdict_malformed_json_falls_back_safely() -> None:
    parsed = backend.parse_llm_verdict("Sorry, I cannot determine this image.")
    assert parsed["zone"] == "uncertain"
    assert parsed["confidence"] is None
    assert len(parsed["reasons"]) == 1


# --- Mocked Vision LLM end-to-end tests ---


@pytest.mark.parametrize(
    ("llm_text", "expected_zone", "expected_conf"),
    [
        (
            '{"zone": "likely_synthetic", "confidence": 0.88, "reasons": ["Extra finger on right hand.", "Warped doorframe behind subject."]}',
            "likely_synthetic",
            0.88,
        ),
        (
            '```json\n{"zone": "likely_real", "confidence": 0.79, "reasons": ["Consistent shadow direction across faces."]}\n```',
            "likely_real",
            0.79,
        ),
        (
            '{"zone": "bogus_zone", "confidence": 0.65, "reasons": ["Blurry background text."]}',
            "uncertain",
            0.65,
        ),
        (
            '{"zone": "likely_synthetic", "confidence": 4.2, "reasons": ["Asymmetric earrings melting into earlobe."]}',
            "likely_synthetic",
            1.0,
        ),
    ],
)
def test_verify_llm_mode_mocked_responses(
    monkeypatch: pytest.MonkeyPatch,
    llm_text: str,
    expected_zone: str,
    expected_conf: float,
) -> None:
    monkeypatch.setenv("USE_LLM", "1")
    monkeypatch.setenv("LLM_API_KEY", "test-mock-key-not-real")
    monkeypatch.setenv("LLM_BASE_URL", "https://example.invalid/v1beta/openai")
    monkeypatch.setenv("LLM_MODEL", "gemini-3.5-flash-lite")

    mock_http_response = MagicMock()
    mock_http_response.status_code = 200
    mock_http_response.json.return_value = {
        "choices": [{"message": {"content": llm_text}}]
    }

    mock_post = AsyncMock(return_value=mock_http_response)

    with patch("main.httpx.AsyncClient.post", mock_post):
        client = TestClient(backend.app)
        assert client.get("/health").json() == {"status": "ok", "mode": "llm"}

        # Upload a PNG to confirm it gets re-encoded to a JPEG data URL before sending to the LLM.
        raw_png = make_test_image_bytes(fmt="PNG", size=(200, 150), mode="RGBA")
        resp = client.post(
            "/verify",
            files={"file": ("forward.png", raw_png, "image/png")},
            data={"source_url": "blob:https://web.whatsapp.com/abc"},
        )

    assert resp.status_code == 200
    body = resp.json()
    assert body["zone"] == expected_zone
    assert body["confidence"] == expected_conf
    assert body["mode"] == "llm"
    assert body["model_id"] == "gemini-3.5-flash-lite"
    assert len(body["reasons"]) <= 5
    assert any("200x150 PNG" in r for r in body["reasons"])

    # Verify outbound payload sent temperature=0 and JPEG base64 data URL.
    assert mock_post.await_count == 1
    sent_payload = mock_post.call_args.kwargs["json"]
    assert sent_payload["temperature"] == 0
    assert sent_payload["model"] == "gemini-3.5-flash-lite"
    img_url = sent_payload["messages"][1]["content"][1]["image_url"]["url"]
    assert img_url.startswith("data:image/jpeg;base64,")


def test_verify_llm_mode_missing_api_key_returns_503(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("USE_LLM", "1")
    monkeypatch.delenv("LLM_API_KEY", raising=False)

    client = TestClient(backend.app)
    raw = make_test_image_bytes(fmt="JPEG")
    resp = client.post(
        "/verify",
        files={"file": ("sample.jpg", raw, "image/jpeg")},
        data={"source_url": ""},
    )
    assert resp.status_code == 503
    assert "LLM_API_KEY" in resp.json()["detail"]

# WhatsApp Forward Verifier

A privacy-first Chrome Extension (Manifest V3) and lightweight Python FastAPI backend that lets users verify suspicious forwarded images directly inside **WhatsApp Web** (and on any website via right-click), plus a fallback drag-and-drop upload page that generates shareable **1080×1350 PNG report cards**.

> **Evidence, not proof.** Every verdict uses a three-zone assessment (**Likely real**, **Uncertain — needs human review**, **Likely synthetic or manipulated**) backed by concrete visual observations rather than false certainty.

---

## Why This Exists

Misinformation in India frequently spreads as forwarded WhatsApp images inside family and community groups. By the time an image arrives, it has been resized, re-encoded through repeated JPEG compression, and stripped of EXIF metadata. Existing tools require downloading the image, uploading it to an unknown website, and interpreting opaque percentage scores.

**WhatsApp Forward Verifier** brings one-click inspection directly into WhatsApp Web:

1. Hover over any chat image (`>= 120×120` px — avatars, stickers, icons, and emoji are ignored).
2. Click the green **`✓ Verify`** pill on that specific image.
3. Review the verdict panel (zone, confidence, concrete visual observations, SHA-256 fingerprint).
4. Click **Copy report** to paste the short summary back into the group chat yourself.

---

## Architecture

```text
WhatsApp Web (extension/whatsapp.js)          Other Websites (extension/content.js)
  ├─ Hover ≥120×120 non-avatar image            └─ Right-click "Verify this image"
  ├─ Click "✓ Verify" (opt-in only)                          │
  └─ Fetch blob: → FileReader data URL                       │ chrome.contextMenus
     (offscreen <canvas> fallback)                           │
                 │ chrome.runtime.sendMessage                │
                 ▼                                           ▼
        MV3 Service Worker (extension/background.js)
          └─ Bypasses WhatsApp Web's strict connect-src CSP & cross-origin CORS
                                      │
                        POST /verify (multipart/form-data)
                                      ▼
                    FastAPI Backend (backend/main.py)
                      ├─ GET /       → Fallback upload UI + 1080×1350 PNG card (web/index.html)
                      ├─ GET /health → {"status": "ok", "mode": "llm" | "model" | "demo"}
                      └─ POST /verify (processed strictly in RAM — never saved to disk)
                           ├─ SHA-256 hash + dimensions + EXIF presence context
                           ├─ Re-encode to RGB JPEG in memory
                           ├─ Demo mode (USE_LLM=0) → "uncertain" + metadata context
                           └─ LLM mode  (USE_LLM=1) → OpenAI-compatible Vision API (Gemini default)
                                                      + defensive JSON parser
```

### Key Technical Decisions (Useful for Judging Q&A)

- **WhatsApp `blob:` URL extraction (`extension/whatsapp.js`)**: WhatsApp Web decrypts incoming media in-browser and exposes chat photos as ephemeral `blob:https://web.whatsapp.com/...` URLs. Because `blob:` URLs only exist inside the page's origin, the content script fetches the blob on click, converts it to a base64 `data:` URL via `FileReader`, and falls back to drawing the `<img>` onto an offscreen `<canvas>` if `fetch()` is blocked.
- **CSP workaround (`extension/background.js`)**: WhatsApp Web's strict Content-Security-Policy blocks content scripts from calling `http://localhost:8000` directly. Passing the image payload via `chrome.runtime.sendMessage` to the MV3 service worker moves all backend networking outside page CSP.
- **Shadow DOM UI isolation**: All injected buttons and verdict panels live inside a Shadow DOM root so WhatsApp Web styles cannot break the panel and extension CSS cannot leak into WhatsApp.

---

## Project Structure

```text
.
├── backend/
│   ├── .env.example          # Environment variable template (never commit .env)
│   ├── main.py               # FastAPI app (GET /, GET /health, POST /verify)
│   ├── requirements.txt      # Python dependencies
│   └── test_main.py          # Automated unit & mocked-LLM test suite
├── extension/
│   ├── manifest.json         # Chrome Manifest V3 definition
│   ├── background.js         # Service worker (CSP-safe backend proxy + context menu)
│   ├── whatsapp.js           # WhatsApp Web hover button, blob extractor, verdict card
│   ├── content.js            # Right-click verdict overlay for other websites
│   ├── popup.html            # Backend URL configuration popup
│   └── popup.js              # Saves backend URL & tests GET /health
├── web/
│   └── index.html            # Fallback drag-and-drop uploader + 1080×1350 PNG card
├── tools/
│   └── compression_test.py   # JPEG 90/70/50/30 + 720px robustness benchmark
├── test-images/
│   ├── real/.gitkeep         # Place ground-truth authentic images here
│   └── fake/.gitkeep         # Place ground-truth synthetic/edited images here
├── PITCH.md                  # Hackathon pitch, 60s demo script, judge Q&A
├── README.md
└── .gitignore
```

---

## Setup & Run Instructions

### 1. Start the Backend (Demo Mode or LLM Mode)

```bash
cd backend
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

*(Windows PowerShell: use `.venv\Scripts\Activate.ps1` instead of `source .venv/bin/activate`.)*

Run immediately in **Demo Mode** (no API key needed; returns `"uncertain"` with image metadata/EXIF context instead of fabricating a verdict):

```bash
uvicorn main:app --host 127.0.0.1 --port 8000 --reload
```

Verify it is live:

- Health endpoint: http://localhost:8000/health
- Fallback upload page: http://localhost:8000/

### 2. Enable Vision LLM Mode (Gemini Default)

Never hardcode your API key or place it inside `extension/`. Configure it locally in `backend/.env` (which is excluded by `.gitignore`):

```bash
cp backend/.env.example backend/.env
```

Edit `backend/.env`:

```env
USE_LLM=1
LLM_API_KEY=your_gemini_api_key_here
LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai
LLM_MODEL=gemini-3.5-flash-lite
```

You can obtain a free Gemini API key from Google AI Studio (https://aistudio.google.com/apikey), or point `LLM_BASE_URL` and `LLM_MODEL` to any OpenAI-compatible vision endpoint. Restart `uvicorn` after saving `backend/.env`, then check `http://localhost:8000/health` to confirm `{"status": "ok", "mode": "llm"}`.

### 3. Load the Extension (Google Chrome or Microsoft Edge)

The Manifest V3 extension runs natively in both **Google Chrome** and **Microsoft Edge**:

**Google Chrome:**
1. Open Chrome and navigate to `chrome://extensions`.
2. Toggle **Developer mode** ON (top-right corner).
3. Click **Load unpacked** and select the `extension/` folder inside this repository.

**Microsoft Edge:**
1. Open Edge and navigate to `edge://extensions`.
2. Toggle **Developer mode** ON (left sidebar).
3. Click **Load unpacked** and select the same `extension/` folder inside this repository.

In either browser, click the extension icon in the toolbar, confirm the Backend URL is `http://localhost:8000`, and click **Save & test** — it should report `Connected — mode: demo` (or `mode: llm`).

### 4. Test Across All Three Flows

- **WhatsApp Web**: Open https://web.whatsapp.com, open any chat containing a photo, hover over an image (`>= 120×120` px), click the green **`✓ Verify`** button at its top-right, inspect the verdict card, and click **Copy report** if you want to paste it back into the chat.
- **Any other website**: Right-click any web image and choose **Verify this image** from the context menu.
- **Fallback upload page**: Open http://localhost:8000/, drag-and-drop an image, click **Verify image**, and export a text report or a **1080×1350 PNG report card**.

### 5. Run the Automated Backend Tests

```bash
cd backend
.venv/bin/pytest -v test_main.py
```

---

## Compression Robustness Testing

WhatsApp aggressively compresses and downscales images as they are forwarded across groups. To measure how well your configured model holds up under repeated compression:

1. Place sample authentic photos in `test-images/real/` and AI-generated/manipulated images in `test-images/fake/`.
2. Make sure the backend is running (`http://localhost:8000`).
3. Run:

```bash
backend/.venv/bin/python tools/compression_test.py --url http://localhost:8000 --delay 1.0
```

The script generates five variants in memory per image (`jpeg_q90`, `jpeg_q70`, `jpeg_q50`, `jpeg_q30`, and `resize_720px`), sends each to `POST /verify`, writes detailed rows to `results.csv` (gitignored), and prints a summary table showing **Correct / Wrong / Uncertain / Accuracy (excluding uncertain)** per variant.

> **API call warning**: In LLM mode (`USE_LLM=1`), every `(image × variant)` makes a real API call (e.g., 10 images × 5 variants = 50 calls). Test with a small batch first and pass `--delay` to stay within free-tier rate limits.

---

## Privacy Design (Non-Negotiable)

- **Zero auto-scanning**: No background DOM scanning, no chat scraping, and no reading of message text or contact names.
- **Explicit click-only capture**: Nothing leaves the browser until the user clicks `✓ Verify` or right-clicks `Verify this image` on one specific image.
- **Never auto-sends messages**: The extension never writes into WhatsApp's composer box or sends replies automatically. Users copy the report and choose whether to share it.
- **In-memory backend**: `backend/main.py` decodes and re-encodes images strictly in RAM (`io.BytesIO`). Uploaded images are never stored on disk or in a database.
- **Transparent upload warning**: The fallback web page explicitly warns users not to upload private or intimate images to any server they do not control.

---

## Honest Limits & Hybrid Roadmap

1. **Evidence, not proof**: Visual forensic analysis is probabilistic. Missing EXIF metadata is normal after WhatsApp compression and is shown strictly as context, never as proof.
2. **No fabricated heatmaps**: In Vision LLM mode, the backend outputs structured, visible artifact observations only — it does not fake a pixel-level manipulation heatmap.
3. **AI-generated images vs. face-swap deepfakes**:
   - **AI-generated image detection** checks whole-image synthesis cues (hands/fingers, teeth, eyes/reflections, text/signage, lighting, background geometry, skin texture).
   - **Face-swap deepfake detection** focuses on localized identity replacement (jawline blending seams, skin-tone/sharpness mismatches, temporal flickering in video).
   - **What this tool targets**: Primarily **AI-generated and visibly manipulated still images** shared as WhatsApp forwards, with partial visibility into crude face-swap boundary/lighting seams. It is **not** a frame-level video deepfake detector.
4. **Hybrid Roadmap (Next Milestone)**:
   - **Detector scores, LLM explains**: Pair a specialized compression-resilient pixel/frequency forensic detector (which outputs calibrated probability scores and authentic spatial heatmaps) with a vision LLM that translates flagged regions into plain-language explanations suitable for everyday WhatsApp users in English and Indian regional languages.

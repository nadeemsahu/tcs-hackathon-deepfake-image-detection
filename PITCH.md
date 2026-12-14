# WhatsApp Forward Verifier — Hackathon Pitch

## One-Liner

**One-click, privacy-first image verification right inside WhatsApp Web — giving everyday users concrete visual evidence and a shareable report before they hit Forward.**

---

## The Problem

In India, misinformation rarely arrives with a URL or fact-check badge. It arrives as a forwarded photo inside a family, neighborhood, or workplace WhatsApp group:

- By the third or fourth forward, WhatsApp has **re-compressed and resized** the photo and **stripped all EXIF metadata**.
- Existing deepfake/AI detectors force users to download the image, leave WhatsApp, visit a third-party website, and guess what `"78% Fake"` even means.
- Because the friction is too high, people forward first and question later.

---

## The Solution

**WhatsApp Forward Verifier** meets users where misinformation actually spreads:

1. **Zero-friction WhatsApp Web integration**: Hover over any chat photo (`>= 120×120` px) and click the green **`✓ Verify`** pill.
2. **Three-zone honest verdict**: Classifies images as **Likely real**, **Uncertain — needs human review**, or **Likely synthetic or manipulated**, paired with concrete visible cues (hands, eyes/reflections, text/signage, lighting, blending boundaries) — never vague black-box scores.
3. **Social counter-speech built in**: One click copies a polite, plain-language report back to the user's clipboard (never auto-sending!) so they can gently warn their group, or download a **1080×1350 PNG report card** from the fallback web uploader to share on WhatsApp Status or mobile chats.
4. **Works everywhere**: Right-click **Verify this image** works on news sites and social feeds across Chrome.

---

## Why It Wins

1. **Built for Compression Reality**: Includes `tools/compression_test.py` to benchmark accuracy across JPEG Q90/Q70/Q50/Q30 and 720px WhatsApp-style resizing — measuring *real-world* forward resilience instead of clean studio PNGs.
2. **Three-Zone Verdict Prevents False Certainty**: Real-world forwarded images are often too blurry to judge. Having an explicit **`Uncertain — needs human review`** middle zone drastically lowers harmful false accusations compared to binary real/fake classifiers.
3. **Shareable Report Closes the Loop**: Verifying an image for yourself helps one person; pasting a clear, evidence-backed summary (or a crisp `1080×1350` PNG card) back into a 200-person family group protects everyone in that group.
4. **India-First, Privacy-First Engineering**: Designed specifically around WhatsApp Web's `blob:` media model, strict CSP constraints, stripped EXIF reality, zero auto-scanning, and zero image retention.

---

## 60-Second Live Demo Script

- **0:00 – 0:10 (Hook)**: *"In India, fake images don't spread on websites — they spread as compressed WhatsApp forwards. Today, verifying one means downloading it, uploading it to an unknown site, and staring at a mystery percentage."*
- **0:10 – 0:25 (WhatsApp Web Hover & Click)**: Open WhatsApp Web, hover over a forwarded image in a chat, point out that avatars/stickers are ignored and **nothing is sent until you click**. Click the green **`✓ Verify`** pill.
- **0:25 – 0:42 (Verdict & Copy Report)**: Show the dark verdict panel popping up in the bottom-right: three-zone verdict, confidence percentage, concrete visual artifacts (e.g., distorted fingers/signage + EXIF context clearly marked as non-proof), and the **"Evidence, not proof"** disclaimer. Click **Copy report** and paste it into the chat manually to show the user stays in full control.
- **0:42 – 0:52 (Fallback Upload & 1080×1350 PNG Card)**: Switch to `http://localhost:8000/`, drop an image, and click **Download PNG Card** to reveal the ready-to-share `1080×1350` report card for WhatsApp mobile/Status.
- **0:52 – 1:00 (Engineering Rigor & Close)**: Flash the `compression_test.py` robustness table (`Q90 → Q30 → 720px`) and close: *"Privacy-first, honest about uncertainty, and built for how India actually shares images."*

---

## Judge Q&A Prep

### 1. What about unseen image generators (new Midjourney/Flux/Sora versions)?
Pure pixel-artifact classifiers often overfit to fingerprints of training-era generators and drop sharply on unseen models. Semantic vision forensic inspection checks **physical and anatomical consistency** (lighting directions, catchlights, text legibility, hand/ear/jewellery geometry, face blending seams), which generalizes across unseen generators whenever physical errors occur. That said, hyper-realistic new generators can still leave zero obvious visual cues — which is why we frame output as **evidence, not proof** and route ambiguous cases to **`Uncertain`**.

### 2. How do you handle false positives on real, heavily compressed photos?
Two safeguards:
1. Our forensic prompt explicitly instructs the model that WhatsApp JPEG blockiness, downscaling, and missing EXIF are **normal for authentic forwards** and must not trigger `likely_synthetic`.
2. Our **three-zone architecture** gives the model an explicit `uncertain` exit whenever compression obscures fine details, and `tools/compression_test.py` tracks both **wrong rate** and **accuracy excluding uncertain** across JPEG Q90 → Q30 and 720px downscaling.

### 3. Isn't reading WhatsApp chats a huge privacy risk?
We engineered privacy as a **hard architectural invariant**, not a policy promise:
- Zero `MutationObserver` auto-scanning, zero message text scraping, zero contact reading.
- Zero network calls happen on hover. Only the **one image** the user clicks `✓ Verify` on is extracted from its page `blob:` URL and sent through the background service worker.
- The backend processes images **strictly in RAM** (`io.BytesIO`) with no database and no disk storage.
- The extension **never auto-sends messages** inside WhatsApp — copying and pasting is always a human decision.

### 4. Who pays to run this at scale?
Three realistic deployment/sustainability models:
- **Citizen / Civic Fact-Checking Orgs & Newsrooms** (e.g., IFCN-certified Indian fact-checkers like Alt News, Boom, Factly): host the backend for journalists and community moderators using low-cost flash vision models (fractions of a paisa per check).
- **Self-hosted / Enterprise / Campus**: zero-database stateless FastAPI container runs cheaply on any small cloud instance or local machine with BYO API key.
- **Hybrid Tiering (Cost Optimization)**: run a fast local/CPU forensic pre-filter first; only invoke the vision LLM to generate human-readable explanations on borderline or flagged images, cutting API costs by 70–85%.

### 5. Why use a Vision LLM instead of a dedicated deepfake/AI detector model?
For a hackathon MVP targeting real users, a Vision LLM solves two hard problems simultaneously: **compression-resilient semantic reasoning** and **human-readable explanations** ("the shop sign text is garbled and the hand has six fingers" persuades a family group far better than "0.84 fake").
- **Our Hybrid Roadmap**: Dedicated detectors and Vision LLMs are complementary, not competing. In production: **Detector model scores + produces a real pixel heatmap → Vision LLM explains the flagged regions in plain language** (including Hindi/regional translations).

---

## Honest Limits

- **AI-Generated Image Detection vs. Face-Swap Deepfake Detection**: These are related but distinct problems. AI-generated detection evaluates whole-scene synthesis cues, whereas face-swap deepfake detection focuses on subtle localized identity replacement and temporal video artifacts. **This project primarily targets AI-generated and visibly manipulated still images** forwarded on WhatsApp, with partial visibility into crude face-swap blending/lighting seams; it does **not** perform frame-level video deepfake detection.
- **No Fake Heatmaps**: LLM mode returns concrete text artifact observations only — we never draw synthetic heatmaps unless backed by a real spatial detector model.
- **Evidence, Not Proof**: Automated tools assist human judgment; they never replace checking credible news sources and context.

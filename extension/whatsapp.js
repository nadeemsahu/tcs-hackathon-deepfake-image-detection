/**
 * WhatsApp Forward Verifier — WhatsApp Web Content Script
 *
 * PRIVACY DESIGN (NON-NEGOTIABLE):
 * - NO auto-scanning: no MutationObserver scanning chat messages, no background
 *   fetching, no reading of chat text or contact names.
 * - ZERO network calls happen on hover. An image is read and sent ONLY when
 *   the user explicitly clicks the green "✓ Verify" button on that single image.
 * - NEVER auto-sends or injects text into WhatsApp's message composer. The user
 *   clicks "Copy report" and chooses whether/where to paste it themselves.
 *
 * WHATSAPP BLOB: URL HANDLING:
 * - WhatsApp Web decrypts incoming media in the browser and renders chat photos
 *   via ephemeral `blob:https://web.whatsapp.com/...` URLs. Those blob URLs ONLY
 *   resolve inside WhatsApp Web's own page origin — the background service worker
 *   cannot fetch them directly.
 * - On click, this script fetches the blob inside page context, converts it to a
 *   base64 data URL with FileReader, and falls back to drawing the <img> onto an
 *   offscreen <canvas> if fetch() is blocked or the blob URL was revoked.
 *
 * CSP WORKAROUND:
 * - WhatsApp Web's Content-Security-Policy blocks content scripts from calling
 *   http://localhost:8000 directly. Instead, this script passes the data URL to
 *   background.js via chrome.runtime.sendMessage, and the service worker performs
 *   the POST /verify request outside page CSP.
 */

(function () {
  "use strict";

  const MIN_IMAGE_PX = 120;
  const HIDE_DELAY_MS = 220;
  const HOST_ID = "wfv-whatsapp-shadow-host";

  const ZONE_META = {
    likely_real: {
      tag: "LIKELY REAL",
      headline: "Likely real",
      accent: "#10b981",
      softBg: "rgba(16, 185, 129, 0.14)",
      textAccent: "#6ee7b7"
    },
    uncertain: {
      tag: "UNCERTAIN",
      headline: "Uncertain — needs human review",
      accent: "#f59e0b",
      softBg: "rgba(245, 158, 11, 0.14)",
      textAccent: "#fcd34d"
    },
    likely_synthetic: {
      tag: "LIKELY SYNTHETIC",
      headline: "Likely synthetic or manipulated",
      accent: "#ef4444",
      softBg: "rgba(239, 68, 68, 0.14)",
      textAccent: "#fca5a5"
    }
  };

  let shadowRoot = null;
  let verifyBtn = null;
  let panelEl = null;
  let activeImg = null;
  let hideTimer = null;
  let isHoveringBtn = false;
  let latestReportText = "";
  let cachedBackendUrl = "http://localhost:8000";

  const PANEL_STYLES = `
    :host {
      all: initial;
      position: fixed;
      inset: 0;
      z-index: 2147483647;
      pointer-events: none;
      font-family: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }

    * {
      box-sizing: border-box;
    }

    .wfv-btn {
      position: fixed;
      pointer-events: auto;
      display: none;
      align-items: center;
      gap: 6px;
      height: 32px;
      padding: 0 12px;
      border-radius: 999px;
      border: 1px solid rgba(52, 211, 153, 0.7);
      background: #064e3b;
      color: #ecfdf5;
      font-family: inherit;
      font-size: 12px;
      font-weight: 700;
      letter-spacing: 0.01em;
      cursor: pointer;
      box-shadow: 0 6px 18px rgba(0, 0, 0, 0.42);
      transition: background 0.14s ease, transform 0.12s ease;
      user-select: none;
    }

    .wfv-btn.visible {
      display: inline-flex;
    }

    .wfv-btn:hover {
      background: #059669;
      color: #ffffff;
      transform: translateY(-1px);
    }

    .wfv-btn:active {
      transform: translateY(0);
    }

    .wfv-panel {
      position: fixed;
      right: 20px;
      bottom: 20px;
      width: 376px;
      max-width: calc(100vw - 32px);
      max-height: calc(100vh - 40px);
      overflow-y: auto;
      pointer-events: auto;
      display: none;
      background: #0f172a;
      color: #f8fafc;
      border: 1px solid #1e293b;
      border-top: 3px solid #10b981;
      border-radius: 12px;
      box-shadow: 0 18px 42px rgba(0, 0, 0, 0.55);
      font-size: 13px;
      line-height: 1.45;
    }

    .wfv-panel.visible {
      display: block;
    }

    .wfv-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 12px 14px;
      border-bottom: 1px solid #1e293b;
    }

    .wfv-brand {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 12px;
      font-weight: 700;
      letter-spacing: 0.02em;
      color: #e2e8f0;
    }

    .wfv-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #10b981;
    }

    .wfv-close {
      width: 26px;
      height: 26px;
      border-radius: 6px;
      border: 1px solid #334155;
      background: #131c31;
      color: #cbd5e1;
      font-size: 16px;
      line-height: 1;
      cursor: pointer;
      display: grid;
      place-items: center;
    }

    .wfv-close:hover {
      background: #1e293b;
      color: #ffffff;
    }

    .wfv-body {
      padding: 14px;
    }

    .wfv-loading {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 8px 2px;
      color: #cbd5e1;
    }

    .wfv-spinner {
      width: 20px;
      height: 20px;
      border: 2.5px solid rgba(16, 185, 129, 0.25);
      border-top-color: #10b981;
      border-radius: 50%;
      animation: wfv-spin 0.75s linear infinite;
      flex-shrink: 0;
    }

    @keyframes wfv-spin {
      to { transform: rotate(360deg); }
    }

    .wfv-verdict-box {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      padding: 12px;
      border-radius: 8px;
      border: 1px solid #334155;
      background: #090d16;
      margin-bottom: 12px;
    }

    .wfv-zone-tag {
      display: inline-block;
      padding: 2px 7px;
      border-radius: 4px;
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.05em;
      text-transform: uppercase;
      margin-bottom: 5px;
    }

    .wfv-headline {
      margin: 0;
      font-size: 15px;
      font-weight: 700;
      color: #f8fafc;
      line-height: 1.25;
    }

    .wfv-conf {
      text-align: right;
      flex-shrink: 0;
      font-variant-numeric: tabular-nums;
    }

    .wfv-conf-val {
      font-size: 19px;
      font-weight: 700;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      line-height: 1.1;
    }

    .wfv-conf-label {
      font-size: 10px;
      color: #94a3b8;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }

    .wfv-honesty {
      padding: 8px 10px;
      border-radius: 6px;
      background: #131c31;
      border-left: 3px solid #10b981;
      font-size: 11.5px;
      color: #cbd5e1;
      margin-bottom: 12px;
    }

    .wfv-section-label {
      font-size: 10.5px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: #94a3b8;
      margin: 0 0 6px;
    }

    .wfv-reasons {
      margin: 0 0 12px;
      padding-left: 17px;
      color: #e2e8f0;
      font-size: 12.5px;
    }

    .wfv-reasons li {
      margin-bottom: 5px;
    }

    .wfv-meta {
      display: flex;
      justify-content: space-between;
      gap: 8px;
      padding-top: 8px;
      margin-bottom: 12px;
      border-top: 1px solid #1e293b;
      font-size: 11px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      color: #94a3b8;
    }

    .wfv-actions {
      display: flex;
      gap: 8px;
      align-items: center;
    }

    .wfv-copy-btn {
      flex: 1;
      height: 34px;
      border-radius: 8px;
      border: 1px solid #10b981;
      background: #10b981;
      color: #032219;
      font-family: inherit;
      font-size: 12.5px;
      font-weight: 700;
      cursor: pointer;
    }

    .wfv-copy-btn:hover {
      background: #34d399;
      border-color: #34d399;
    }

    .wfv-error-title {
      margin: 0 0 6px;
      font-size: 14px;
      font-weight: 700;
      color: #fca5a5;
    }

    .wfv-error-msg {
      margin: 0 0 8px;
      color: #f8fafc;
      font-size: 12.5px;
    }

    .wfv-error-hint {
      margin: 0;
      padding: 8px 10px;
      border-radius: 6px;
      background: #131c31;
      border: 1px solid #334155;
      color: #cbd5e1;
      font-size: 12px;
    }

    .wfv-error-hint a {
      color: #6ee7b7;
      text-decoration: underline;
    }
  `;

  function ensureShadowUi() {
    if (shadowRoot) return;
    let host = document.getElementById(HOST_ID);
    if (!host) {
      host = document.createElement("div");
      host.id = HOST_ID;
      document.documentElement.appendChild(host);
    }
    shadowRoot = host.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = PANEL_STYLES;
    shadowRoot.appendChild(style);

    verifyBtn = document.createElement("button");
    verifyBtn.type = "button";
    verifyBtn.className = "wfv-btn";
    verifyBtn.textContent = "✓ Verify";
    verifyBtn.setAttribute("aria-label", "Verify this image");
    shadowRoot.appendChild(verifyBtn);

    panelEl = document.createElement("aside");
    panelEl.className = "wfv-panel";
    panelEl.setAttribute("role", "dialog");
    panelEl.setAttribute("aria-label", "WhatsApp Forward Verifier result");
    shadowRoot.appendChild(panelEl);

    verifyBtn.addEventListener("mouseenter", () => {
      isHoveringBtn = true;
      cancelHideButton();
    });

    verifyBtn.addEventListener("mouseleave", () => {
      isHoveringBtn = false;
      scheduleHideButton();
    });

    verifyBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (activeImg) {
        const targetImg = activeImg;
        hideButtonImmediate();
        handleVerifyClick(targetImg);
      }
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && panelEl && panelEl.classList.contains("visible")) {
        closePanel();
      }
    });
  }

  function closePanel() {
    if (panelEl) {
      panelEl.classList.remove("visible");
      panelEl.innerHTML = "";
    }
  }

  function cancelHideButton() {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  }

  function hideButtonImmediate() {
    cancelHideButton();
    activeImg = null;
    if (verifyBtn) {
      verifyBtn.classList.remove("visible");
    }
  }

  function scheduleHideButton() {
    cancelHideButton();
    hideTimer = setTimeout(() => {
      if (!isHoveringBtn) {
        hideButtonImmediate();
      }
    }, HIDE_DELAY_MS);
  }

  /**
   * Filter out avatars, stickers, UI icons, and inline emoji so the hover button
   * appears only on genuine chat images (>= 120x120 px).
   */
  function isEligibleChatImage(node) {
    if (!node || node.tagName !== "IMG" || !node.isConnected) {
      return false;
    }

    const src = (node.currentSrc || node.src || "").trim();
    if (!src) return false;

    const lowerSrc = src.toLowerCase();
    // Skip inline SVG icons, WhatsApp profile pictures, static UI assets, and emoji CDN assets.
    if (
      lowerSrc.startsWith("data:image/svg") ||
      lowerSrc.includes("pps.whatsapp.net") ||
      lowerSrc.includes("static.whatsapp.net") ||
      lowerSrc.includes("/emoji/") ||
      lowerSrc.includes("sticker") ||
      lowerSrc.endsWith(".svg")
    ) {
      return false;
    }

    // WhatsApp Web renders custom emoji as <img alt="😂" class="...emoji...">
    const alt = (node.alt || "").trim();
    if (alt && /^[\p{Extended_Pictographic}\uFE0F\u200D]{1,4}$/u.test(alt)) {
      return false;
    }

    const rect = node.getBoundingClientRect();
    if (rect.width < MIN_IMAGE_PX || rect.height < MIN_IMAGE_PX) {
      return false;
    }
    if (node.complete && (node.naturalWidth < MIN_IMAGE_PX || node.naturalHeight < MIN_IMAGE_PX)) {
      return false;
    }

    const aspectRatio = rect.width / rect.height;
    if (aspectRatio > 5 || aspectRatio < 0.2) {
      return false;
    }

    // Ignore avatars in the left chat list (#side) and chat/contact headers.
    if (node.closest("#side, header, nav")) {
      return false;
    }

    // Walk up a few ancestors to skip avatars, stickers, emoji pickers, and profile previews.
    let el = node;
    for (let depth = 0; depth < 5 && el; depth += 1) {
      const testId = (el.getAttribute && (el.getAttribute("data-testid") || "")) || "";
      const ariaLabel = (el.getAttribute && (el.getAttribute("aria-label") || "")) || "";
      const cls = typeof el.className === "string" ? el.className : "";
      const combined = (testId + " " + ariaLabel + " " + cls).toLowerCase();
      if (
        combined.includes("avatar") ||
        combined.includes("sticker") ||
        combined.includes("emoji") ||
        combined.includes("profile-pic") ||
        combined.includes("contact-photo") ||
        combined.includes("reaction")
      ) {
        return false;
      }
      el = el.parentElement;
    }

    // Skip circular images (e.g. group member avatars rendered inside chat bubbles).
    const style = window.getComputedStyle(node);
    const radiusStr = style.borderTopLeftRadius || "";
    const minDim = Math.min(rect.width, rect.height);
    if (radiusStr.endsWith("%")) {
      if (parseFloat(radiusStr) >= 45) return false;
    } else if (radiusStr.endsWith("px")) {
      if (parseFloat(radiusStr) >= minDim * 0.45) return false;
    }

    return true;
  }

  function positionVerifyButton(img) {
    if (!verifyBtn || !img || !img.isConnected) {
      hideButtonImmediate();
      return;
    }
    const rect = img.getBoundingClientRect();
    if (
      rect.width < MIN_IMAGE_PX ||
      rect.height < MIN_IMAGE_PX ||
      rect.bottom < 0 ||
      rect.top > window.innerHeight ||
      rect.right < 0 ||
      rect.left > window.innerWidth
    ) {
      hideButtonImmediate();
      return;
    }

    const btnWidth = 84;
    const top = Math.max(8, Math.min(window.innerHeight - 40, rect.top + 10));
    const left = Math.max(8, Math.min(window.innerWidth - btnWidth - 8, rect.right - btnWidth - 10));

    verifyBtn.style.top = Math.round(top) + "px";
    verifyBtn.style.left = Math.round(left) + "px";
    verifyBtn.classList.add("visible");
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        if (typeof reader.result === "string") {
          resolve(reader.result);
        } else {
          reject(new Error("FileReader did not produce a data URL."));
        }
      };
      reader.onerror = () => reject(new Error("Failed to read image blob."));
      reader.readAsDataURL(blob);
    });
  }

  function canvasFallbackDataUrl(img) {
    const width = img.naturalWidth || Math.round(img.getBoundingClientRect().width);
    const height = img.naturalHeight || Math.round(img.getBoundingClientRect().height);
    if (!width || !height) {
      throw new Error("Image dimensions unavailable for canvas fallback.");
    }
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Could not initialize 2D canvas context.");
    }
    ctx.drawImage(img, 0, 0, width, height);
    return canvas.toDataURL("image/jpeg", 0.92);
  }

  /**
   * Extract a WhatsApp Web image into a base64 data URL.
   * Step 1: Fetch the page-scoped blob: URL directly in content-script context.
   * Step 2: If fetch() fails (revoked blob, opaque cross-origin src), fall back
   *         to drawing the loaded <img> onto an offscreen <canvas>.
   */
  async function extractImageAsDataUrl(img) {
    const src = img.currentSrc || img.src || "";
    if (src.startsWith("data:image/")) {
      return src;
    }

    let fetchErr = null;
    if (src) {
      try {
        const resp = await fetch(src);
        if (!resp.ok) {
          throw new Error("Blob fetch returned HTTP " + resp.status);
        }
        const blob = await resp.blob();
        if (!blob.size) {
          throw new Error("Fetched blob was empty.");
        }
        return await blobToDataUrl(blob);
      } catch (err) {
        fetchErr = err;
      }
    }

    try {
      return canvasFallbackDataUrl(img);
    } catch (canvasErr) {
      const detail =
        (fetchErr && fetchErr.message ? fetchErr.message + "; " : "") +
        (canvasErr && canvasErr.message ? canvasErr.message : "canvas blocked");
      throw new Error(detail);
    }
  }

  function buildCopyReportText(result) {
    const meta = ZONE_META[result.zone] || ZONE_META.uncertain;
    const confStr =
      typeof result.confidence === "number"
        ? Math.round(result.confidence * 100) + "%"
        : "N/A (Demo mode)";
    const reasons = (result.reasons || []).map((r) => "• " + r).join("\n");
    const shortSha = (result.sha256 || "").slice(0, 12);
    return [
      "WhatsApp Forward Verifier",
      "Verdict: " + meta.headline + " (Confidence: " + confStr + ")",
      reasons,
      "SHA-256: " + (shortSha ? shortSha + "..." : "N/A"),
      "Note: Evidence, not proof — check original source before forwarding."
    ].join("\n");
  }

  async function copyToClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    document.body.removeChild(ta);
  }

  function createHeaderElement(titleText) {
    const header = document.createElement("div");
    header.className = "wfv-header";

    const brand = document.createElement("div");
    brand.className = "wfv-brand";
    const dot = document.createElement("span");
    dot.className = "wfv-dot";
    const label = document.createElement("span");
    label.textContent = titleText;
    brand.appendChild(dot);
    brand.appendChild(label);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "wfv-close";
    closeBtn.textContent = "×";
    closeBtn.setAttribute("aria-label", "Close verification panel");
    closeBtn.addEventListener("click", closePanel);

    header.appendChild(brand);
    header.appendChild(closeBtn);
    return header;
  }

  function renderLoadingPanel() {
    ensureShadowUi();
    panelEl.innerHTML = "";
    panelEl.style.borderTopColor = "#10b981";
    panelEl.appendChild(createHeaderElement("WhatsApp Forward Verifier"));

    const body = document.createElement("div");
    body.className = "wfv-body";
    const row = document.createElement("div");
    row.className = "wfv-loading";

    const spinner = document.createElement("div");
    spinner.className = "wfv-spinner";
    const textWrap = document.createElement("div");
    const strong = document.createElement("strong");
    strong.textContent = "Analyzing selected image...";
    strong.style.display = "block";
    strong.style.color = "#f8fafc";
    const sub = document.createElement("span");
    sub.textContent = "Checking visual cues in memory only.";
    sub.style.fontSize = "12px";
    sub.style.color = "#94a3b8";

    textWrap.appendChild(strong);
    textWrap.appendChild(sub);
    row.appendChild(spinner);
    row.appendChild(textWrap);
    body.appendChild(row);
    panelEl.appendChild(body);
    panelEl.classList.add("visible");
  }

  function renderVerdictPanel(result) {
    ensureShadowUi();
    const meta = ZONE_META[result.zone] || ZONE_META.uncertain;
    latestReportText = buildCopyReportText(result);

    panelEl.innerHTML = "";
    panelEl.style.borderTopColor = "#10b981";
    panelEl.appendChild(createHeaderElement("WhatsApp Forward Verifier"));

    const body = document.createElement("div");
    body.className = "wfv-body";

    // Verdict box
    const box = document.createElement("div");
    box.className = "wfv-verdict-box";
    box.style.borderColor = meta.accent;

    const left = document.createElement("div");
    const tag = document.createElement("span");
    tag.className = "wfv-zone-tag";
    tag.textContent = meta.tag;
    tag.style.background = meta.softBg;
    tag.style.color = meta.textAccent;

    const headline = document.createElement("h3");
    headline.className = "wfv-headline";
    headline.textContent = meta.headline;
    left.appendChild(tag);
    left.appendChild(headline);

    const conf = document.createElement("div");
    conf.className = "wfv-conf";
    const confVal = document.createElement("div");
    confVal.className = "wfv-conf-val";
    confVal.style.color = meta.textAccent;
    confVal.textContent =
      typeof result.confidence === "number" ? Math.round(result.confidence * 100) + "%" : "N/A";
    const confLabel = document.createElement("div");
    confLabel.className = "wfv-conf-label";
    confLabel.textContent = "Confidence";
    conf.appendChild(confVal);
    conf.appendChild(confLabel);

    box.appendChild(left);
    box.appendChild(conf);
    body.appendChild(box);

    // Honesty reminder
    const honesty = document.createElement("div");
    honesty.className = "wfv-honesty";
    honesty.textContent =
      "Evidence, not proof — check context and original source before forwarding.";
    body.appendChild(honesty);

    // Reasons list
    const label = document.createElement("p");
    label.className = "wfv-section-label";
    label.textContent = "Observations & context";
    body.appendChild(label);

    const ul = document.createElement("ul");
    ul.className = "wfv-reasons";
    const reasons = Array.isArray(result.reasons) && result.reasons.length
      ? result.reasons
      : ["No concrete visual artifacts reported; review manually."];
    reasons.forEach((item) => {
      const li = document.createElement("li");
      li.textContent = item;
      ul.appendChild(li);
    });
    body.appendChild(ul);

    // Footer metadata
    const metaRow = document.createElement("div");
    metaRow.className = "wfv-meta";
    const shaSpan = document.createElement("span");
    shaSpan.textContent = "SHA-256: " + (result.sha256 || "n/a").slice(0, 12) + "...";
    const modeSpan = document.createElement("span");
    modeSpan.textContent = (result.mode || "demo") + " / " + (result.model_id || "demo");
    metaRow.appendChild(shaSpan);
    metaRow.appendChild(modeSpan);
    body.appendChild(metaRow);

    // Copy report button (NEVER auto-sends in WhatsApp)
    const actions = document.createElement("div");
    actions.className = "wfv-actions";
    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "wfv-copy-btn";
    copyBtn.textContent = "Copy report";
    copyBtn.addEventListener("click", async () => {
      try {
        await copyToClipboard(latestReportText);
        copyBtn.textContent = "Copied — paste in chat if needed";
        setTimeout(() => {
          copyBtn.textContent = "Copy report";
        }, 2500);
      } catch {
        copyBtn.textContent = "Copy blocked by browser";
      }
    });
    actions.appendChild(copyBtn);
    body.appendChild(actions);

    panelEl.appendChild(body);
    panelEl.classList.add("visible");
  }

  function renderErrorPanel(title, message, hint, backendUrl) {
    ensureShadowUi();
    panelEl.innerHTML = "";
    panelEl.style.borderTopColor = "#ef4444";
    panelEl.appendChild(createHeaderElement("WhatsApp Forward Verifier"));

    const body = document.createElement("div");
    body.className = "wfv-body";

    const h = document.createElement("h3");
    h.className = "wfv-error-title";
    h.textContent = title;

    const p = document.createElement("p");
    p.className = "wfv-error-msg";
    p.textContent = message;

    const hintBox = document.createElement("p");
    hintBox.className = "wfv-error-hint";
    hintBox.textContent = hint + " ";

    const fallbackUrl = (backendUrl || cachedBackendUrl || "http://localhost:8000").replace(/\/+$/, "") + "/";
    const link = document.createElement("a");
    link.href = fallbackUrl;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "Open fallback upload page";
    hintBox.appendChild(link);

    body.appendChild(h);
    body.appendChild(p);
    body.appendChild(hintBox);
    panelEl.appendChild(body);
    panelEl.classList.add("visible");
  }

  async function handleVerifyClick(img) {
    renderLoadingPanel();

    let dataUrl;
    try {
      dataUrl = await extractImageAsDataUrl(img);
    } catch (err) {
      renderErrorPanel(
        "Could not read WhatsApp image",
        "Browser blocked reading this image blob (" + ((err && err.message) || "unknown error") + ").",
        "Next step: download/save the image from WhatsApp and upload it manually via the fallback page.",
        cachedBackendUrl
      );
      return;
    }

    try {
      const response = await chrome.runtime.sendMessage({
        type: "VERIFY_IMAGE_DATA",
        dataUrl,
        sourceUrl: img.currentSrc || img.src || window.location.href,
        filename: "whatsapp-forward.jpg"
      });

      if (response && response.backendUrl) {
        cachedBackendUrl = response.backendUrl;
      }

      if (!response || !response.ok) {
        const errObj = (response && response.error) || {};
        renderErrorPanel(
          errObj.code === "BACKEND_UNREACHABLE"
            ? "Verification backend is offline"
            : "Verification failed",
          errObj.message || "Could not verify this image.",
          errObj.hint || "Check that the FastAPI backend is running and configured in the extension popup.",
          errObj.backendUrl || cachedBackendUrl
        );
        return;
      }

      renderVerdictPanel(response.result);
    } catch (err) {
      renderErrorPanel(
        "Extension communication error",
        (err && err.message) || "Could not reach the extension background worker.",
        "Reload WhatsApp Web after reloading the extension in chrome://extensions or edge://extensions.",
        cachedBackendUrl
      );
    }
  }

  // Hover delegation — zero polling, zero auto-scanning.
  document.addEventListener(
    "mouseover",
    (event) => {
      const target = event.target;
      if (target && target.tagName === "IMG" && isEligibleChatImage(target)) {
        ensureShadowUi();
        cancelHideButton();
        activeImg = target;
        positionVerifyButton(target);
      }
    },
    true
  );

  document.addEventListener(
    "mouseout",
    (event) => {
      if (activeImg && event.target === activeImg) {
        scheduleHideButton();
      }
    },
    true
  );

  window.addEventListener(
    "scroll",
    () => {
      if (activeImg) positionVerifyButton(activeImg);
    },
    true
  );

  window.addEventListener("resize", () => {
    if (activeImg) positionVerifyButton(activeImg);
  });

  // Also support context-menu right-click verification inside WhatsApp Web.
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== "object") return false;

    if (message.backendUrl) {
      cachedBackendUrl = message.backendUrl;
    }

    if (message.type === "SHOW_LOADING") {
      renderLoadingPanel();
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === "SHOW_VERDICT") {
      renderVerdictPanel(message.result);
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === "SHOW_ERROR") {
      const errObj = message.error || {};
      renderErrorPanel(
        "Verification failed",
        errObj.message || "Could not verify image.",
        errObj.hint || "Check backend status or use the fallback upload page.",
        errObj.backendUrl || cachedBackendUrl
      );
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === "EXTRACT_IMAGE_URL") {
      (async () => {
        try {
          const imgs = Array.from(document.querySelectorAll("img"));
          const match = imgs.find(
            (el) => el.currentSrc === message.srcUrl || el.src === message.srcUrl
          );
          if (match) {
            const dataUrl = await extractImageAsDataUrl(match);
            sendResponse({ ok: true, dataUrl });
            return;
          }
          const resp = await fetch(message.srcUrl);
          if (!resp.ok) throw new Error("Blob fetch HTTP " + resp.status);
          const blob = await resp.blob();
          const dataUrl = await blobToDataUrl(blob);
          sendResponse({ ok: true, dataUrl });
        } catch (err) {
          sendResponse({ ok: false, message: (err && err.message) || "Blob extraction failed." });
        }
      })();
      return true;
    }

    return false;
  });
})();

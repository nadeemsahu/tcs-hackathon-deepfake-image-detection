/**
 * WhatsApp Forward Verifier — General Web Content Script (Right-Click Flow)
 *
 * PRIVACY DESIGN:
 * - Dormant until the user explicitly right-clicks an image and chooses
 *   "Verify this image" from the browser context menu.
 * - Zero page scanning, zero DOM observers, zero unprompted network requests.
 * - Renders an isolated Shadow DOM verdict panel in the bottom-right corner.
 */

(function () {
  "use strict";

  const HOST_ID = "wfv-web-shadow-host";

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
  let panelEl = null;
  let latestReportText = "";
  let cachedBackendUrl = "http://localhost:8000";

  const STYLES = `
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

    .wfv-copy-btn {
      width: 100%;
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

  function ensureShadowPanel() {
    if (shadowRoot) return;
    let host = document.getElementById(HOST_ID);
    if (!host) {
      host = document.createElement("div");
      host.id = HOST_ID;
      document.documentElement.appendChild(host);
    }
    shadowRoot = host.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = STYLES;
    shadowRoot.appendChild(style);

    panelEl = document.createElement("aside");
    panelEl.className = "wfv-panel";
    panelEl.setAttribute("role", "dialog");
    panelEl.setAttribute("aria-label", "Image verification result");
    shadowRoot.appendChild(panelEl);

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

  function createHeader() {
    const header = document.createElement("div");
    header.className = "wfv-header";

    const brand = document.createElement("div");
    brand.className = "wfv-brand";
    const dot = document.createElement("span");
    dot.className = "wfv-dot";
    const label = document.createElement("span");
    label.textContent = "WhatsApp Forward Verifier";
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

  function buildReportText(result) {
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
      "Note: Evidence, not proof — check original source before sharing."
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

  function renderLoading() {
    ensureShadowPanel();
    panelEl.innerHTML = "";
    panelEl.style.borderTopColor = "#10b981";
    panelEl.appendChild(createHeader());

    const body = document.createElement("div");
    body.className = "wfv-body";
    const row = document.createElement("div");
    row.className = "wfv-loading";

    const spinner = document.createElement("div");
    spinner.className = "wfv-spinner";
    const textWrap = document.createElement("div");
    const strong = document.createElement("strong");
    strong.textContent = "Analyzing image...";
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

  function renderVerdict(result) {
    ensureShadowPanel();
    const meta = ZONE_META[result.zone] || ZONE_META.uncertain;
    latestReportText = buildReportText(result);

    panelEl.innerHTML = "";
    panelEl.style.borderTopColor = "#10b981";
    panelEl.appendChild(createHeader());

    const body = document.createElement("div");
    body.className = "wfv-body";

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

    const honesty = document.createElement("div");
    honesty.className = "wfv-honesty";
    honesty.textContent =
      "Evidence, not proof — check context and original source before sharing.";
    body.appendChild(honesty);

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

    const metaRow = document.createElement("div");
    metaRow.className = "wfv-meta";
    const shaSpan = document.createElement("span");
    shaSpan.textContent = "SHA-256: " + (result.sha256 || "n/a").slice(0, 12) + "...";
    const modeSpan = document.createElement("span");
    modeSpan.textContent = (result.mode || "demo") + " / " + (result.model_id || "demo");
    metaRow.appendChild(shaSpan);
    metaRow.appendChild(modeSpan);
    body.appendChild(metaRow);

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "wfv-copy-btn";
    copyBtn.textContent = "Copy report";
    copyBtn.addEventListener("click", async () => {
      try {
        await copyToClipboard(latestReportText);
        copyBtn.textContent = "Copied to clipboard";
        setTimeout(() => {
          copyBtn.textContent = "Copy report";
        }, 2400);
      } catch {
        copyBtn.textContent = "Copy blocked by browser";
      }
    });
    body.appendChild(copyBtn);

    panelEl.appendChild(body);
    panelEl.classList.add("visible");
  }

  function renderError(error, backendUrl) {
    ensureShadowPanel();
    panelEl.innerHTML = "";
    panelEl.style.borderTopColor = "#ef4444";
    panelEl.appendChild(createHeader());

    const body = document.createElement("div");
    body.className = "wfv-body";

    const h = document.createElement("h3");
    h.className = "wfv-error-title";
    h.textContent =
      error && error.code === "BACKEND_UNREACHABLE"
        ? "Verification backend is offline"
        : "Verification failed";

    const p = document.createElement("p");
    p.className = "wfv-error-msg";
    p.textContent = (error && error.message) || "Could not verify this image.";

    const hint = document.createElement("p");
    hint.className = "wfv-error-hint";
    hint.textContent =
      ((error && error.hint) || "Start the backend or check the URL in the extension popup.") + " ";

    const fallbackUrl = (backendUrl || cachedBackendUrl || "http://localhost:8000").replace(/\/+$/, "") + "/";
    const link = document.createElement("a");
    link.href = fallbackUrl;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "Open fallback upload page";
    hint.appendChild(link);

    body.appendChild(h);
    body.appendChild(p);
    body.appendChild(hint);
    panelEl.appendChild(body);
    panelEl.classList.add("visible");
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        if (typeof reader.result === "string") resolve(reader.result);
        else reject(new Error("FileReader returned non-string result."));
      };
      reader.onerror = () => reject(new Error("Failed to read image blob."));
      reader.readAsDataURL(blob);
    });
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== "object") return false;

    if (message.backendUrl) {
      cachedBackendUrl = message.backendUrl;
    }

    if (message.type === "SHOW_LOADING") {
      renderLoading();
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === "SHOW_VERDICT") {
      renderVerdict(message.result);
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === "SHOW_ERROR") {
      renderError(message.error, message.backendUrl);
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === "EXTRACT_IMAGE_URL") {
      (async () => {
        try {
          const resp = await fetch(message.srcUrl);
          if (!resp.ok) throw new Error("HTTP " + resp.status);
          const blob = await resp.blob();
          const dataUrl = await blobToDataUrl(blob);
          sendResponse({ ok: true, dataUrl });
        } catch (err) {
          sendResponse({ ok: false, message: (err && err.message) || "Blob fetch failed." });
        }
      })();
      return true;
    }

    return false;
  });
})();

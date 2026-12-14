/**
 * WhatsApp Forward Verifier — Popup Script
 * Persists backend URL in chrome.storage.sync and tests GET /health.
 */

(function () {
  "use strict";

  const DEFAULT_BACKEND_URL = "http://localhost:8000";

  const urlInput = document.getElementById("backendUrl");
  const saveTestBtn = document.getElementById("saveTestBtn");
  const openUploadBtn = document.getElementById("openUploadBtn");
  const statusBox = document.getElementById("statusBox");

  function setStatus(kind, message) {
    statusBox.textContent = message;
    statusBox.className = "status visible" + (kind ? " " + kind : "");
  }

  function validateAndNormalizeUrl(raw) {
    const trimmed = String(raw || "").trim().replace(/\/+$/, "");
    if (!trimmed) {
      return DEFAULT_BACKEND_URL;
    }
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  }

  async function testHealth(baseUrl) {
    setStatus("", "Testing " + baseUrl + "/health ...");
    saveTestBtn.disabled = true;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const resp = await fetch(baseUrl + "/health", {
        method: "GET",
        signal: controller.signal
      });
      clearTimeout(timer);

      if (!resp.ok) {
        throw new Error("HTTP " + resp.status);
      }
      const data = await resp.json();
      if (data && data.status === "ok") {
        setStatus(
          "ok",
          "Connected (" + baseUrl + ") — mode: " + (data.mode || "unknown")
        );
      } else {
        setStatus("err", "Unexpected response from /health endpoint.");
      }
    } catch (err) {
      setStatus(
        "err",
        "Backend unreachable at " +
          baseUrl +
          ". Start FastAPI (uvicorn main:app --reload in backend/) and retry."
      );
    } finally {
      saveTestBtn.disabled = false;
    }
  }

  async function readStoredBackendUrl() {
    try {
      const stored = await chrome.storage.sync.get({ backendUrl: DEFAULT_BACKEND_URL });
      return stored.backendUrl;
    } catch {
      // Fallback for signed-out or policy-restricted Edge/Chrome profiles where sync storage is unavailable.
      try {
        const localStored = await chrome.storage.local.get({ backendUrl: DEFAULT_BACKEND_URL });
        return localStored.backendUrl;
      } catch {
        return DEFAULT_BACKEND_URL;
      }
    }
  }

  async function saveBackendUrl(url) {
    try {
      await chrome.storage.sync.set({ backendUrl: url });
    } catch {
      await chrome.storage.local.set({ backendUrl: url });
    }
  }

  async function init() {
    const raw = await readStoredBackendUrl();
    const current = validateAndNormalizeUrl(raw) || DEFAULT_BACKEND_URL;
    urlInput.value = current;
  }

  saveTestBtn.addEventListener("click", async () => {
    const normalized = validateAndNormalizeUrl(urlInput.value);
    if (!normalized) {
      setStatus("err", "Enter a valid http:// or https:// backend URL.");
      return;
    }
    urlInput.value = normalized;
    await saveBackendUrl(normalized);
    await testHealth(normalized);
  });

  openUploadBtn.addEventListener("click", () => {
    const normalized = validateAndNormalizeUrl(urlInput.value) || DEFAULT_BACKEND_URL;
    chrome.tabs.create({ url: normalized + "/" });
  });

  urlInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      saveTestBtn.click();
    }
  });

  init();
})();

/**
 * WhatsApp Forward Verifier — Manifest V3 Background Service Worker
 *
 * WHY BACKEND CALLS LIVE HERE (CSP & CORS WORKAROUND):
 * - WhatsApp Web enforces a strict Content-Security-Policy (connect-src) that
 *   blocks content scripts running on web.whatsapp.com from calling http://localhost:8000.
 * - The extension service worker runs in its own privileged origin, exempt from
 *   page-level CSP and third-party image CORS restrictions.
 * - Therefore, whatsapp.js extracts the page-scoped blob: image into a data URL
 *   and sends it here via chrome.runtime.sendMessage; this worker POSTs it to
 *   the configured FastAPI backend.
 *
 * PRIVACY & SECURITY DESIGN:
 * - Zero background scanning, zero polling, zero storage of image bytes.
 * - Only triggered when the user explicitly clicks "✓ Verify" or right-clicks
 *   "Verify this image" on one specific image.
 * - Never holds or transmits LLM API keys (those live strictly in backend/.env).
 */

"use strict";

const DEFAULT_BACKEND_URL = "http://localhost:8000";
const CONTEXT_MENU_ID = "verify-image";
const REQUEST_TIMEOUT_MS = 45000;

function normalizeBackendUrl(raw) {
  const cleaned = String(raw || "").trim().replace(/\/+$/, "");
  if (!cleaned) return DEFAULT_BACKEND_URL;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return DEFAULT_BACKEND_URL;
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  } catch {
    return DEFAULT_BACKEND_URL;
  }
}

async function getBackendUrl() {
  try {
    const stored = await chrome.storage.sync.get({ backendUrl: DEFAULT_BACKEND_URL });
    return normalizeBackendUrl(stored.backendUrl);
  } catch {
    // Fallback for signed-out or policy-restricted Edge/Chrome profiles where sync storage is unavailable.
    try {
      const localStored = await chrome.storage.local.get({ backendUrl: DEFAULT_BACKEND_URL });
      return normalizeBackendUrl(localStored.backendUrl);
    } catch {
      return DEFAULT_BACKEND_URL;
    }
  }
}

/**
 * Decode a base64 data URL (data:image/...;base64,...) into a Blob without
 * relying on fetch(dataUrl), ensuring deterministic behavior inside MV3 workers.
 */
function dataUrlToBlob(dataUrl) {
  if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:")) {
    throw new Error("Invalid image data URL received from page.");
  }
  const commaIdx = dataUrl.indexOf(",");
  if (commaIdx === -1) {
    throw new Error("Malformed image data URL.");
  }
  const header = dataUrl.slice(5, commaIdx);
  const body = dataUrl.slice(commaIdx + 1);
  const mimeMatch = header.match(/^([^;]+)/);
  const mimeType = mimeMatch && mimeMatch[1] ? mimeMatch[1] : "image/jpeg";
  const isBase64 = header.includes(";base64");

  if (!isBase64) {
    const decoded = decodeURIComponent(body);
    return new Blob([decoded], { type: mimeType });
  }

  const binary = atob(body);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

function makeStructuredError(code, message, hint, backendUrl) {
  return {
    code,
    message,
    hint,
    backendUrl: backendUrl || DEFAULT_BACKEND_URL
  };
}

/**
 * POST one image Blob to {backendUrl}/verify as multipart/form-data.
 */
async function postImageToBackend(blob, filename, sourceUrl) {
  const backendUrl = await getBackendUrl();
  const endpoint = backendUrl + "/verify";

  const formData = new FormData();
  formData.append("file", blob, filename || "image.jpg");
  formData.append("source_url", sourceUrl || "");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      body: formData,
      signal: controller.signal
    });
  } catch (err) {
    clearTimeout(timer);
    if (err && err.name === "AbortError") {
      throw makeStructuredError(
        "TIMEOUT",
        "Verification timed out after 45 seconds.",
        "The backend or vision API took too long to respond. Retry once or check backend terminal logs.",
        backendUrl
      );
    }
    throw makeStructuredError(
      "BACKEND_UNREACHABLE",
      "Could not connect to backend at " + backendUrl + ".",
      "Start the local FastAPI backend (uvicorn main:app --reload in backend/) or update the URL in the extension popup.",
      backendUrl
    );
  } finally {
    clearTimeout(timer);
  }

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const serverDetail =
      (payload && typeof payload.detail === "string" && payload.detail) ||
      "Backend returned HTTP " + response.status + ".";
    const hint =
      response.status === 503
        ? "Add LLM_API_KEY in backend/.env and restart the backend, or set USE_LLM=0 for Demo Mode."
        : "Check backend terminal logs or try uploading the image at " + backendUrl + "/.";
    throw makeStructuredError("API_ERROR", serverDetail, hint, backendUrl);
  }

  return payload;
}

/**
 * Create the right-click "Verify this image" context menu on install/update.
 */
function ensureContextMenu() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: CONTEXT_MENU_ID,
      title: "Verify this image",
      contexts: ["image"]
    });
  });
}

chrome.runtime.onInstalled.addListener(() => {
  ensureContextMenu();
});

chrome.runtime.onStartup.addListener(() => {
  ensureContextMenu();
});

/**
 * Receive explicit click-to-verify payloads from whatsapp.js (or content.js).
 */
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== "object") {
    return false;
  }

  if (message.type === "VERIFY_IMAGE_DATA") {
    (async () => {
      const backendUrl = await getBackendUrl();
      try {
        const blob = dataUrlToBlob(message.dataUrl);
        if (!blob.size) {
          throw makeStructuredError(
            "EMPTY_IMAGE",
            "Extracted image was empty.",
            "Save the image and test it via the fallback upload page at " + backendUrl + "/.",
            backendUrl
          );
        }
        const result = await postImageToBackend(
          blob,
          message.filename || "whatsapp-image.jpg",
          message.sourceUrl || ""
        );
        sendResponse({ ok: true, result, backendUrl });
      } catch (err) {
        const structured =
          err && err.code
            ? err
            : makeStructuredError(
                "UNKNOWN_ERROR",
                (err && err.message) || "Unexpected verification failure.",
                "Try again or upload the image directly at " + backendUrl + "/.",
                backendUrl
              );
        sendResponse({ ok: false, error: structured, backendUrl });
      }
    })();
    return true; // Keep response channel open for async work.
  }

  return false;
});

async function safeSendTabMessage(tabId, payload) {
  try {
    return await chrome.tabs.sendMessage(tabId, payload);
  } catch {
    return null;
  }
}

/**
 * Right-click "Verify this image" flow for other websites (and WhatsApp fallback).
 */
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== CONTEXT_MENU_ID || !tab || typeof tab.id !== "number") {
    return;
  }

  const tabId = tab.id;
  const srcUrl = info.srcUrl || "";
  const backendUrl = await getBackendUrl();

  await safeSendTabMessage(tabId, {
    type: "SHOW_LOADING",
    sourceUrl: srcUrl,
    backendUrl
  });

  try {
    let imageBlob = null;

    if (srcUrl.startsWith("data:")) {
      imageBlob = dataUrlToBlob(srcUrl);
    } else if (srcUrl.startsWith("blob:")) {
      // blob: URLs only exist inside the tab's origin; ask the content script to extract it.
      const extracted = await safeSendTabMessage(tabId, {
        type: "EXTRACT_IMAGE_URL",
        srcUrl
      });
      if (!extracted || !extracted.ok || !extracted.dataUrl) {
        throw makeStructuredError(
          "BLOB_BLOCKED",
          (extracted && extracted.message) ||
            "Browser blocked reading this page-scoped blob image.",
          "Save the image to your device and verify it on the fallback upload page at " + backendUrl + "/.",
          backendUrl
        );
      }
      imageBlob = dataUrlToBlob(extracted.dataUrl);
    } else if (srcUrl.startsWith("http://") || srcUrl.startsWith("https://")) {
      // Fetch directly in the service worker to bypass page-level CORS restrictions.
      const imgResp = await fetch(srcUrl, { credentials: "omit" });
      if (!imgResp.ok) {
        throw makeStructuredError(
          "IMAGE_FETCH_FAILED",
          "Could not download image from source website (HTTP " + imgResp.status + ").",
          "The site may require login or block direct image fetches. Save the image and upload it at " +
            backendUrl +
            "/.",
          backendUrl
        );
      }
      const contentType = (imgResp.headers.get("content-type") || "").toLowerCase();
      if (contentType.includes("text/html")) {
        throw makeStructuredError(
          "IMAGE_FETCH_FAILED",
          "Image URL returned an HTML page instead of image bytes.",
          "Save the image directly and verify it at " + backendUrl + "/.",
          backendUrl
        );
      }
      imageBlob = await imgResp.blob();
    } else {
      throw makeStructuredError(
        "UNSUPPORTED_URL",
        "Cannot read image from unsupported URL scheme.",
        "Save the image to disk and verify it via the fallback upload page at " + backendUrl + "/.",
        backendUrl
      );
    }

    if (!imageBlob || !imageBlob.size) {
      throw makeStructuredError(
        "EMPTY_IMAGE",
        "Downloaded image was empty (0 bytes).",
        "Save the image and test it at " + backendUrl + "/.",
        backendUrl
      );
    }

    const result = await postImageToBackend(imageBlob, "web-image.jpg", srcUrl);
    await safeSendTabMessage(tabId, {
      type: "SHOW_VERDICT",
      result,
      backendUrl
    });
  } catch (err) {
    const structured =
      err && err.code
        ? err
        : makeStructuredError(
            "VERIFY_FAILED",
            (err && err.message) || "Could not verify this image.",
            "Ensure the backend is running at " + backendUrl + " or upload the image at " + backendUrl + "/.",
            backendUrl
          );
    await safeSendTabMessage(tabId, {
      type: "SHOW_ERROR",
      error: structured,
      backendUrl
    });
  }
});

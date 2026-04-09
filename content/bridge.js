/**
 * SignBridge — Bridge Script (PAGE context)
 *
 * This file is injected as a <script> tag into the host page (Meet/Zoom)
 * so it runs in the PAGE context (not the extension sandbox).
 *
 * It:
 *  1. Loads MediaPipe Hands from CDN
 *  2. Opens a camera stream via getUserMedia
 *  3. Runs frame-by-frame landmark detection
 *  4. Posts landmark results back to the content script via window.postMessage
 *
 * Communication protocol:
 *  PAGE → EXTENSION:  { type: 'SIGNBRIDGE_LANDMARKS', landmarks, handedness, timestamp }
 *  PAGE → EXTENSION:  { type: 'SIGNBRIDGE_READY' }
 *  PAGE → EXTENSION:  { type: 'SIGNBRIDGE_ERROR', message }
 *  EXTENSION → PAGE:  { type: 'SIGNBRIDGE_CMD', cmd: 'stop' | 'pause' | 'resume' }
 */

(async () => {
  'use strict';

  const TAG = '[SignBridge/Bridge]';

  // Guard against double-injection (e.g. navigating within Meet)
  if (window.__signBridgeInitialized) {
    console.log(TAG, 'Already initialised — skipping.');
    return;
  }
  window.__signBridgeInitialized = true;

  // ── Resolve extension base URL ────────────────────────────────────────────────
  // content.js (isolated world) stamps this into the DOM before requesting injection.
  // We cannot call chrome.runtime.getURL here because we run in the MAIN world.
  const extMeta = document.querySelector('meta[name="signbridge-ext-url"]');
  const EXT_BASE = extMeta ? extMeta.content : '';
  if (!EXT_BASE) {
    console.error(TAG, 'Extension base URL not found in DOM. Aborting.');
    return;
  }

  let stream = null;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' },
      audio: false,
    });
  } catch (err) {
    console.error(TAG, 'getUserMedia failed:', err);
    window.postMessage({
      type: 'SIGNBRIDGE_ERROR',
      source: 'signbridge-bridge',
      message: 'Camera access denied: ' + err.message,
    }, '*');
    return;
  }

  const video = document.createElement('video');
  video.srcObject = stream;
  video.autoplay = true;
  video.muted = true;
  video.playsInline = true;
  // Hidden — we only need it as a source for MediaPipe
  video.style.cssText = 'position:fixed;width:1px;height:1px;opacity:0;pointer-events:none;';
  document.body.appendChild(video);

  await new Promise((resolve) => {
    video.addEventListener('loadeddata', resolve, { once: true });
  });

  // Offscreen canvas for frame sampling
  const canvas = new OffscreenCanvas(320, 240);
  const ctx = canvas.getContext('2d');

  // ── Wait for window.Hands (hands.js initialises asynchronously) ───────────────
  {
    let retries = 0;
    while (!window.Hands && retries < 60) {
      await new Promise((r) => setTimeout(r, 100));
      retries++;
    }
    if (!window.Hands) {
      const msg = 'window.Hands unavailable after 6 s — hands.js did not load.';
      console.error(TAG, msg);
      window.postMessage({ type: 'SIGNBRIDGE_ERROR', source: 'signbridge-bridge', message: msg }, '*');
      return;
    }
    console.log(TAG, 'window.Hands is ready.');
  }

  // ── MediaPipe Hands — Trusted Types & CORS bypass ───────────────────────────
  //
  // Google Meet enforces Trusted Types, which blocks hands.js's internal yc()
  // function from calling element.setAttribute("src", chrome-extension://...).
  //
  // Strategy:
  //  1. Detect SIMD support ourselves so we know which WASM bin to use.
  //  2. Pre-fetch binary assets (packed data + WASM) as blob: URLs.
  //     Blob URLs are same-origin, so locateFile never needs extension URLs.
  //  3. Protect window.createMediapipeSolutionsWasm/PackedAssets with getters
  //     so Bc() can't overwrite our pre-configured Module objects.
  //  4. Ask content.js→background.js to inject the WASM scripts via
  //     chrome.scripting.executeScript (bypasses Trusted Types entirely).
  //  5. Patch Element.prototype.setAttribute to silently no-op extension-URL
  //     src assignments before they reach the native Trusted Types check.
  //  6. Patch document.body.appendChild to fire synthetic load events for
  //     extension script elements so yc() Promises resolve cleanly.

  // — Step 1: detect SIMD support ——
  const vc = new Uint8Array([0,97,115,109,1,0,0,0,1,4,1,96,0,0,3,2,1,0,10,9,1,7,0,65,0,253,15,26,11]);
  let hasSIMD = false;
  try { await WebAssembly.instantiate(vc); hasSIMD = true; } catch (_) {}
  console.log(TAG, 'SIMD support:', hasSIMD);

  // — Step 2: pre-fetch binary assets as blob URLs ——
  const BLOB = {};
  const blobFiles = [
    { key: 'hands_solution_packed_assets.data', mime: 'application/octet-stream' },
    { key: hasSIMD ? 'hands_solution_simd_wasm_bin.wasm' : 'hands_solution_wasm_bin.wasm', mime: 'application/wasm' },
    { key: 'hand_landmark_full.tflite',         mime: 'application/octet-stream' },
    { key: 'hands.binarypb',                     mime: 'application/octet-stream' },
  ];
  console.log(TAG, 'Pre-fetching binary assets…');
  for (const { key, mime } of blobFiles) {
    try {
      const r = await fetch(`${EXT_BASE}libs/mediapipe/${key}`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const buf = await r.arrayBuffer();
      BLOB[key] = URL.createObjectURL(new Blob([buf], { type: mime }));
      console.log(TAG, `Cached ${(buf.byteLength / 1024).toFixed(0)} KB → blob: for ${key}`);
    } catch (e) {
      const msg = `Failed to cache ${key}: ${e.message}`;
      console.error(TAG, msg);
      window.postMessage({ type: 'SIGNBRIDGE_ERROR', source: 'signbridge-bridge', message: msg }, '*');
      return;
    }
  }

  // locateFile: return blob URL for known files, fall back to extension URL
  const locateFile = (file) => BLOB[file] || `${EXT_BASE}libs/mediapipe/${file}`;

  // — Step 2b: install permissive Trusted Types 'default' policy ——
  // Emscripten's generated WASM binary JS uses eval() during initialisation.
  // Meet's Trusted Types enforcement blocks all string→eval coercions with
  // an EvalError unless the page has a 'default' policy. Chrome's spec says:
  //   "If the default policy exists, it is invoked for all string→TrustedScript
  //    coercions that would otherwise throw."
  // By creating a permissive default policy, every eval(str) call in the
  // Emscripten code automatically routes through createScript(str) → approved.
  // NOTE: if Meet already has a default policy this createPolicy() call throws
  // we catch it and proceed anyway (the existing policy may allow the eval).
  if (window.trustedTypes?.createPolicy) {
    try {
      window.trustedTypes.createPolicy('default', {
        createScript:    (s) => s,  // allow all eval() / new Function() calls
        createScriptURL: (s) => s,  // allow all script src strings
        createHTML:      (s) => s,  // allow all innerHTML / outerHTML strings
      });
      console.log(TAG, 'Trusted Types: permissive default policy installed.');
    } catch (e) {
      // Policy already exists or CSP restricts the "default" name — log but continue
      console.warn(TAG, 'Trusted Types default policy not created:', e.message,
        '— existing policy may handle eval correctly.');
    }
  }

  // — Step 3: protect Emscripten globals from Bc()'s xc() overwrite ——

  // Bc() calls xc("createMediapipeSolutionsWasm", {locateFile}) to set a plain
  // config object, THEN yc() loads the script which replaces it with a function.
  // We intercept assignment: ignore plain-object writes once the function exists.
  window.__signBridgePackedAssets = BLOB['hands_solution_packed_assets.data'];
  function makeProtectedGlobal(name, initial) {
    let _val = initial;
    Object.defineProperty(window, name, {
      get: () => _val,
      set: (v) => {
        // Allow function assignment (WASM binary JS sets this to the Emscripten fn)
        if (typeof v === 'function') { _val = v; return; }
        // Ignore config-only object writes from Bc() if we already have a function
        if (typeof _val === 'function') return;
        _val = v;
      },
      configurable: true,
    });
  }
  makeProtectedGlobal('createMediapipeSolutionsWasm', { locateFile });
  makeProtectedGlobal('createMediapipeSolutionsPackedAssets', {
    locateFile,
    getPreloadedPackage: () => {
      // The packed-assets loader checks this first; returning the blob URL here
      // makes the loader do an XHR to the blob URL (same-origin, no CORS issue).
      const url = window.__signBridgePackedAssets;
      window.__signBridgePackedAssets = null;
      return url || null;
    },
  });

  // — Step 4: patch Element.prototype.setAttribute ——
  // Intercept BEFORE the native binding performs the Trusted Types check.
  // By not calling the original, we never reach the TrustedScriptURL assertion.
  {
    const _origSetAttr = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function(name, value) {
      if (this.tagName === 'SCRIPT' && name === 'src' &&
          typeof value === 'string' && value.startsWith('chrome-extension://')) {
        this.__sbExtSrc = value; // stash for appendChild patch
        return; // ← never calls native setAttribute → no Trusted Types error
      }
      return _origSetAttr.call(this, name, value);
    };
  }

  // — Step 5: patch document.body.appendChild ——
  // When yc() appends a <script> whose src was intercepted above, fire a
  // synthetic "load" event so yc()'s Promise resolves correctly.
  {
    const _origAppend = document.body.appendChild.bind(document.body);
    document.body.appendChild = function(node) {
      if (node && node.tagName === 'SCRIPT' && node.__sbExtSrc) {
        console.log(TAG, 'Synthetic load for intercepted script:', node.__sbExtSrc);
        _origAppend(node);
        setTimeout(() => node.dispatchEvent(new Event('load')), 0);
        return node;
      }
      return _origAppend(node);
    };
  }

  // — Step 6: ask background to inject WASM scripts via executeScript ——
  // executeScript bypasses Trusted Types (it's a browser-level op, not DOM).
  // The injected scripts read createMediapipeSolutionsWasm/PackedAssets globals.
  window.postMessage({
    type: 'SIGNBRIDGE_INJECT_WASM',
    source: 'signbridge-bridge',
    simd: hasSIMD,
  }, '*');

  // Poll until WASM binary JS has run and set createMediapipeSolutionsWasm → function
  console.log(TAG, 'Waiting for WASM scripts to be injected…');
  {
    let waited = 0;
    while (typeof window.createMediapipeSolutionsWasm !== 'function' && waited < 200) {
      await new Promise(r => setTimeout(r, 100));
      waited++;
    }
    if (typeof window.createMediapipeSolutionsWasm !== 'function') {
      const msg = 'Timed out waiting for WASM scripts (createMediapipeSolutionsWasm is not a function)';
      console.error(TAG, msg);
      window.postMessage({ type: 'SIGNBRIDGE_ERROR', source: 'signbridge-bridge', message: msg }, '*');
      return;
    }
    console.log(TAG, 'WASM scripts ready — createMediapipeSolutionsWasm is a function.');
  }

  const hands = new window.Hands({ locateFile });

  hands.setOptions({
    maxNumHands: 2,
    modelComplexity: 1,
    minDetectionConfidence: 0.65,
    minTrackingConfidence: 0.5,
    selfieMode: true,
  });

  hands.onResults((results) => {
    const allLandmarks  = results.multiHandLandmarks ?? [];
    const allHandedness = results.multiHandedness    ?? [];

    const landmarks  = allLandmarks[0]  ?? null;
    const landmarks2 = allLandmarks[1]  ?? null;
    const handedness = allHandedness[0]?.label ?? null;

    window.postMessage({
      type:      'SIGNBRIDGE_LANDMARKS',
      source:    'signbridge-bridge',
      landmarks,
      landmarks2,
      handedness,
      timestamp: Date.now(),
    }, '*');
  });

  // Explicitly initialise so errors surface immediately (rather than on first send)
  try {
    console.log(TAG, 'Initialising MediaPipe…');
    await hands.initialize();
    console.log(TAG, 'MediaPipe initialised successfully.');
  } catch (initErr) {
    const msg = 'MediaPipe initialization failed: ' + initErr?.message;
    console.error(TAG, msg, initErr);
    window.postMessage({ type: 'SIGNBRIDGE_ERROR', source: 'signbridge-bridge', message: msg }, '*');
    return;
  }

  // ── Frame Loop ────────────────────────────────────────────────────────────────

  let paused = false;
  let processing = false;
  let frameIndex = 0;
  const FRAME_SKIP = 2;

  const tick = async () => {
    if (!paused && !processing && video.readyState >= 2) {
      frameIndex++;
      if (frameIndex % FRAME_SKIP === 0) {
        processing = true;
        try {
          ctx.drawImage(video, 0, 0, 320, 240);
          const bmp = await createImageBitmap(canvas);
          await hands.send({ image: bmp });
          bmp.close();
        } catch (frameErr) {
          // Log only first occurrence to avoid spam
          if (frameIndex < 10) {
            console.error(TAG, 'Frame send error:', frameErr);
          }
        } finally {
          processing = false;
        }
      }
    }
    requestAnimationFrame(tick);
  };

  requestAnimationFrame(tick);

  // ── Command Listener ──────────────────────────────────────────────────────────

  window.addEventListener('message', (e) => {
    if (!e.data || e.data.type !== 'SIGNBRIDGE_CMD') return;
    const { cmd } = e.data;
    if (cmd === 'stop') {
      stream.getTracks().forEach((t) => t.stop());
      video.remove();
    } else if (cmd === 'pause') {
      paused = true;
    } else if (cmd === 'resume') {
      paused = false;
    }
  });

  // ── Ready Signal ──────────────────────────────────────────────────────────────

  window.postMessage({ type: 'SIGNBRIDGE_READY', source: 'signbridge-bridge' }, '*');
  console.log(TAG, 'Bridge running — MediaPipe active.');
})();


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

  if (window.__signBridgeInitialized) {
    console.log(TAG, 'Already initialised — skipping.');
    return;
  }
  window.__signBridgeInitialized = true;

  // ── Helper: load external script ─────────────────────────────────────────────

  const loadScript = (src) =>
    new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.crossOrigin = 'anonymous';
      s.onload = resolve;
      s.onerror = () => reject(new Error(`Failed to load: ${src}`));
      document.head.appendChild(s);
    });

  // ── Load MediaPipe Hands ─────────────────────────────────────────────────────

  const MEDIAPIPE_VERSION = '0.4.1646424915';
  const MEDIAPIPE_CDN = `https://cdn.jsdelivr.net/npm/@mediapipe/hands@${MEDIAPIPE_VERSION}`;

  try {
    await loadScript(`${MEDIAPIPE_CDN}/hands.js`);
    console.log(TAG, 'MediaPipe Hands JS loaded.');
  } catch (err) {
    console.error(TAG, 'Failed to load MediaPipe:', err);
    window.postMessage({ type: 'SIGNBRIDGE_ERROR', source: 'signbridge-bridge', message: err.message }, '*');
    return;
  }

  // ── Camera Stream ────────────────────────────────────────────────────────────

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

  // ── MediaPipe Hands ──────────────────────────────────────────────────────────

  const hands = new window.Hands({
    locateFile: (file) => `${MEDIAPIPE_CDN}/${file}`,
  });

  hands.setOptions({
    maxNumHands: 2,
    modelComplexity: 1,
    minDetectionConfidence: 0.65,
    minTrackingConfidence: 0.5,
    selfieMode: true,
  });

  hands.onResults((results) => {
    // MediaPipe returns up to 2 hand result sets
    const allLandmarks   = results.multiHandLandmarks  ?? [];
    const allHandedness  = results.multiHandedness     ?? [];

    // Identify dominant (first) and non-dominant (second) hand
    const landmarks  = allLandmarks[0]  ?? null;
    const landmarks2 = allLandmarks[1]  ?? null;
    const handedness = allHandedness[0]?.label ?? null;

    window.postMessage({
      type:        'SIGNBRIDGE_LANDMARKS',
      source:      'signbridge-bridge',
      landmarks,         // primary hand
      landmarks2,        // secondary hand (null if only one visible)
      handedness,
      timestamp:   Date.now(),
    }, '*');
  });

  // ── Frame Loop ───────────────────────────────────────────────────────────────

  let paused = false;
  let processing = false;
  let frameIndex = 0;
  const FRAME_SKIP = 2; // process every Nth frame

  const tick = async () => {
    if (!paused && !processing && video.readyState >= 2) {
      frameIndex++;
      if (frameIndex % FRAME_SKIP === 0) {
        processing = true;
        try {
          ctx.drawImage(video, 0, 0, 320, 240);
          // Convert OffscreenCanvas to ImageBitmap for MediaPipe
          const bmp = await createImageBitmap(canvas);
          await hands.send({ image: bmp });
          bmp.close();
        } catch (_) {
          // swallow — MediaPipe may not be ready yet on first few frames
        } finally {
          processing = false;
        }
      }
    }
    requestAnimationFrame(tick);
  };

  requestAnimationFrame(tick);

  // ── Command Listener ─────────────────────────────────────────────────────────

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

  // ── Ready Signal ─────────────────────────────────────────────────────────────

  window.postMessage({ type: 'SIGNBRIDGE_READY', source: 'signbridge-bridge' }, '*');
  console.log(TAG, 'Bridge running — MediaPipe active.');
})();

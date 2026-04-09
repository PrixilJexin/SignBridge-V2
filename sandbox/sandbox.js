'use strict';

const TAG = '[SignBridge/Sandbox]';

let handsInstance = null;
let handsReady    = false;
let processing    = false;
let frameCount    = 0;

// ── Ping parent immediately so it knows we're loaded ─────────────────────────
// Offscreen.js responds to HELLO with SETUP (avoiding the iframe load race condition).
window.parent.postMessage({ type: 'HELLO' }, '*');
console.log(TAG, 'Sent HELLO to parent.');

// ── Listen for messages from parent (offscreen.js) ───────────────────────────
window.addEventListener('message', async (event) => {
  if (!event.data) return;

  if (event.data.type === 'SETUP') {
    const extBase = event.data.extBase;
    console.log(TAG, 'Received SETUP. EXT_BASE:', extBase);
    await initMediaPipe(extBase);
    return;
  }

  if (event.data.type === 'FRAME') {
    if (!handsReady || processing) return;
    if (!event.data.data || event.data.data.byteLength === 0) {
      console.warn(TAG, 'Received empty/detached frame buffer — skipping.');
      return;
    }

    processing = true;
    frameCount++;
    if (frameCount % 30 === 1) {
      console.log(TAG, `Processing frame #${frameCount}, buffer size: ${event.data.data.byteLength}`);
    }

    try {
      let frameData = event.data.data;
      // If data is an array or object (serialized), convert to Uint8Array
      if (frameData && !ArrayBuffer.isView(frameData) && !(frameData instanceof ArrayBuffer)) {
        frameData = new Uint8Array(frameData);
      }
      const blob = new Blob([frameData], { type: 'image/jpeg' });
      const bmp  = await createImageBitmap(blob);
      await handsInstance.send({ image: bmp });
      bmp.close();
    } catch (e) {
      console.error(TAG, 'Frame processing error:', e);
    } finally {
      processing = false;
    }
  }
});

// ── MediaPipe initialisation ──────────────────────────────────────────────────
async function initMediaPipe(extBase) {
  let retries = 0;
  while (!window.Hands && retries < 100) {
    await new Promise(r => setTimeout(r, 100));
    retries++;
  }
  if (!window.Hands) {
    const msg = 'window.Hands not available — hands.js failed to load.';
    console.error(TAG, msg);
    window.parent.postMessage({ type: 'ERROR', message: msg }, '*');
    return;
  }
  console.log(TAG, 'window.Hands ready. Initialising MediaPipe…');

  const locateFile  = (file) => `${extBase}libs/mediapipe/${file}`;
  handsInstance = new window.Hands({ locateFile });

  handsInstance.setOptions({
    maxNumHands: 2, modelComplexity: 1,
    minDetectionConfidence: 0.65, minTrackingConfidence: 0.5,
    selfieMode: false,
  });

  handsInstance.onResults((results) => {
    const lm = results.multiHandLandmarks;
    window.parent.postMessage({
      type:       'LANDMARKS',
      landmarks:  lm?.[0] ?? null,
      landmarks2: lm?.[1] ?? null,
      handedness: results.multiHandedness?.[0]?.label ?? null,
      timestamp:  Date.now(),
    }, '*');
  });

  try {
    await handsInstance.initialize();
    handsReady = true;
    console.log(TAG, 'MediaPipe Hands initialised ✓');
    window.parent.postMessage({ type: 'READY' }, '*');
  } catch (err) {
    console.error(TAG, 'MediaPipe init failed:', err);
    window.parent.postMessage({ type: 'ERROR', message: err.message }, '*');
  }
}

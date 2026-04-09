'use strict';

const EXT_BASE = chrome.runtime.getURL('');
const iframe   = document.getElementById('sb-sandbox');
let sandboxReady = false;

// ── Receive messages from sandbox iframe ──────────────────────────────────────
window.addEventListener('message', (event) => {
  if (!event.data) return;

  switch (event.data.type) {
    // Sandbox pings us when its script has loaded — we respond with SETUP.
    // This avoids the race where iframe loads before our 'load' listener fires.
    case 'HELLO':
      console.log('[SignBridge/Offscreen] Sandbox said HELLO — sending SETUP.');
      iframe.contentWindow.postMessage({ type: 'SETUP', extBase: EXT_BASE }, '*');
      break;

    case 'READY':
      sandboxReady = true;
      chrome.runtime.sendMessage({ type: 'OFFSCREEN_READY' }).catch(() => {});
      console.log('[SignBridge/Offscreen] Sandbox MediaPipe ready ✓');
      break;

    case 'LANDMARKS':
      chrome.runtime.sendMessage({
        type:      'OFFSCREEN_LANDMARKS',
        landmarks:  event.data.landmarks,
        landmarks2: event.data.landmarks2,
        handedness: event.data.handedness,
        timestamp:  event.data.timestamp,
      }).catch(() => {});
      break;

    case 'ERROR':
      console.error('[SignBridge/Offscreen] Sandbox error:', event.data.message);
      chrome.runtime.sendMessage({
        type: 'OFFSCREEN_ERROR', message: event.data.message,
      }).catch(() => {});
      break;
  }
});

// Fallback: if iframe already loaded before our listener was set up, send SETUP now
if (iframe.contentDocument?.readyState === 'complete') {
  console.log('[SignBridge/Offscreen] Iframe already loaded — sending SETUP directly.');
  iframe.contentWindow.postMessage({ type: 'SETUP', extBase: EXT_BASE }, '*');
}

// ── Receive camera frames from background, forward to sandbox ─────────────────
let _frameCount = 0;
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type !== 'CAMERA_FRAME' || !msg.data) return;
  if (!sandboxReady) return;

  _frameCount++;
  if (_frameCount % 30 === 1) {
    console.log('[SignBridge/Offscreen] Forwarding frame #' + _frameCount + ' to sandbox.');
  }

  try {
    // Forward to sandbox as-is. Cloning is fast for small frames.
    iframe.contentWindow.postMessage(
      { type: 'FRAME', data: msg.data },
      '*'
    );
  } catch (e) {
    console.error('[SignBridge/Offscreen] postMessage to sandbox failed:', e);
  }
});

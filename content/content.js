/**
 * SignBridge — Main Content Script (content script context)
 *
 * Orchestrates everything:
 *  1. Waits for Meet/Zoom page to initialise
 *  2. Injects bridge.js into PAGE context (for MediaPipe + camera)
 *  3. Listens for landmark data via window.postMessage
 *  4. Runs BOTH classifiers on received landmarks:
 *       Tier 1 — SignBridgeClassifier (letters + static signs)
 *       Tier 2 — SignBridgeMotionClassifier (dynamic whole-word signs)
 *  5. Sign classifier takes priority; suppresses letters during sign window
 *  6. Updates SignBridgeOverlay + SignBridgeTranscript + SignBridgeTTS
 *
 * Load order (guaranteed by manifest.json content_scripts array):
 *   tts.js → transcript.js → classifier.js → motion-classifier.js → overlay.js → content.js
 */

(async () => {
  'use strict';

  const TAG = '[SignBridge]';

  // ── Guard: prevent double-injection ─────────────────────────────────────────

  if (window.__signBridgeContentLoaded) {
    console.log(TAG, 'Already loaded — skipping reinitialisation.');
    return;
  }
  window.__signBridgeContentLoaded = true;

  // ── Wait for a meaningful DOM state of the video-conference page ─────────────

  const waitForPage = () =>
    new Promise((resolve) => {
      const check = () => {
        const isMeet = location.hostname.includes('meet.google.com');
        const isZoom = location.hostname.includes('zoom.us');
        if (isMeet) {
          // Meet injects its UI after several seconds — wait for a key element
          const ready = document.querySelector('[data-call-ended], [jsname="R3Eqid"], main');
          if (ready || document.readyState === 'complete') return resolve('meet');
        }
        if (isZoom) {
          const ready = document.querySelector('#wc-container-left, .meeting-client, #zoom-sdk');
          if (ready || document.readyState === 'complete') return resolve('zoom');
        }
        // Fallback
        if (document.readyState === 'complete') resolve(isMeet ? 'meet' : 'zoom');
      };

      if (document.readyState === 'complete') {
        setTimeout(check, 2500);
      } else {
        window.addEventListener('load', () => setTimeout(check, 2500), { once: true });
      }
    });

  const platform = await waitForPage();
  console.log(TAG, `Detected platform: ${platform}`);

  // ── Zoom desktop app detection ────────────────────────────────────────────────
  // The Zoom desktop app uses an Electron-based browser. Indicators:
  //  - navigator.userAgent contains 'Electron'
  //  - window.ZoomMtg SDK globals may be present
  //  - URL is zoom.us but NOT under /wc/ (web client)
  const isZoomDesktop = (
    platform === 'zoom' && (
      /Electron/i.test(navigator.userAgent) ||
      typeof window.ZoomMtg !== 'undefined' ||
      !location.pathname.startsWith('/wc/')
    )
  );

  // ── Create the floating overlay ──────────────────────────────────────────────

  SignBridgeOverlay.createOverlay();
  SignBridgeOverlay.setCameraStatus(false, 'Connecting…');

  // Show Zoom desktop banner if applicable (after overlay is in DOM)
  if (isZoomDesktop) {
    SignBridgeOverlay.showDesktopBanner();
    console.warn(TAG, 'Zoom desktop app detected — SignBridge has limited support.');
  }

  // ── Load user settings ───────────────────────────────────────────────────────

  chrome.storage.sync.get(
    ['confidenceThreshold', 'gestureHoldFrames', 'recognitionMode'],
    (s) => {
      if (s.confidenceThreshold) SignBridgeClassifier.setConfidenceThreshold(s.confidenceThreshold);
      if (s.gestureHoldFrames)   SignBridgeClassifier.setHoldFrames(s.gestureHoldFrames);
      if (s.recognitionMode) {
        SignBridgeMotionClassifier.setMode(s.recognitionMode);
        SignBridgeOverlay.setRecogMode(s.recognitionMode);
      }
    }
  );

  chrome.storage.onChanged.addListener((changes) => {
    if (changes.confidenceThreshold) {
      SignBridgeClassifier.setConfidenceThreshold(changes.confidenceThreshold.newValue);
    }
    if (changes.gestureHoldFrames) {
      SignBridgeClassifier.setHoldFrames(changes.gestureHoldFrames.newValue);
    }
    if (changes.recognitionMode) {
      SignBridgeMotionClassifier.setMode(changes.recognitionMode.newValue);
      SignBridgeOverlay.setRecogMode(changes.recognitionMode.newValue);
    }
  });

  // ── Camera capture (runs in content script context = Meet's camera permission) ──
  // Content scripts run at meet.google.com and inherit its camera permissions.
  // We capture frames here and forward them to the offscreen document (which runs
  // MediaPipe) rather than the other way around — avoids a separate extension
  // camera permission prompt.

  let bridgeReady = false;
  let lastLandmarkTime = 0;
  let noLandmarkFrames = 0;

  // First, spin up the offscreen document (MediaPipe side)
  chrome.runtime.sendMessage({ type: 'INJECT_BRIDGE' }).catch(() => {});

  // Wait a moment for offscreen to start, then begin sending frames
  await new Promise(r => setTimeout(r, 2000));

  let _camStream = null;
  let _camVideo  = null;
  try {
    _camStream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 320 }, height: { ideal: 240 }, facingMode: 'user' },
      audio: false,
    });
    _camVideo = document.createElement('video');
    _camVideo.srcObject  = _camStream;
    _camVideo.autoplay   = true;
    _camVideo.muted      = true;
    _camVideo.playsInline = true;
    _camVideo.style.cssText = 'position:fixed;width:1px;height:1px;opacity:0;pointer-events:none;';
    document.body.appendChild(_camVideo);
    await _camVideo.play().catch(() => {});
    SignBridgeOverlay.setVideoStream(_camStream);
    SignBridgeOverlay.setCameraStatus(true, 'Camera Active');

    // Wait for data but don't hang indefinitely
    await Promise.race([
      new Promise(r => _camVideo.addEventListener('loadeddata', r, { once: true })),
      new Promise(r => setTimeout(r, 1000))
    ]);
    console.log(TAG, `Camera ready — videoWidth:${_camVideo.videoWidth} videoHeight:${_camVideo.videoHeight}`);
  } catch (camErr) {
    console.error(TAG, 'Camera access failed:', camErr);
    SignBridgeOverlay.setCameraStatus(false, 'Camera error: ' + camErr.message.slice(0, 25));
  }

  if (_camVideo) {
    const _fc = new OffscreenCanvas(320, 240);
    const _fctx = _fc.getContext('2d');
    let _fi = 0;
    let _sending = false;

    const _frameTick = async () => {
      if (!_sending && _camVideo.readyState >= 2) {
        _fi++;
        if (_fi % 3 === 0) {
          _sending = true;
          try {
            _fctx.drawImage(_camVideo, 0, 0, 320, 240);
            const blob = await _fc.convertToBlob({ type: 'image/jpeg', quality: 0.65 });
            const ab   = await blob.arrayBuffer();
            const uint8 = new Uint8Array(ab);
            // Convert to plain array for maximum compatibility across message passing
            const plainArr = Array.from(uint8);
            if (_fi % 90 === 3) console.log(TAG, `Sending frame #${_fi}, size: ${plainArr.length} items`);
            chrome.runtime.sendMessage({ type: 'CAMERA_FRAME', data: plainArr }).catch(() => {});
          } catch (frameErr) {
            if (_fi < 30) console.error(TAG, 'Frame capture error:', frameErr);
          }
          _sending = false;
        }
      }
      requestAnimationFrame(_frameTick);
    };
    requestAnimationFrame(_frameTick);
  }

  // ── Listen for messages from bridge (PAGE → EXTENSION) ───────────────────────

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== 'signbridge-bridge') return;


    // ── READY ──────────────────────────────────────────────────────────────────
    if (data.type === 'SIGNBRIDGE_READY') {
      bridgeReady = true;
      SignBridgeOverlay.setCameraStatus(true, 'Camera Active');
      console.log(TAG, 'Bridge ready — MediaPipe is running.');
      return;
    }

    // ── ERROR ──────────────────────────────────────────────────────────────────
    if (data.type === 'SIGNBRIDGE_ERROR') {
      console.error(TAG, 'Bridge error:', data.message);
      SignBridgeOverlay.setCameraStatus(false, 'Error: ' + data.message.slice(0, 30));
      return;
    }

    // ── LANDMARKS ─────────────────────────────────────────────────────────────
    if (data.type === 'SIGNBRIDGE_LANDMARKS') {
      _processLandmarks(data);
    }
  });

  // Shared landmark processing — called from both window.postMessage (bridge.js)
  // and chrome.runtime.onMessage (offscreen document via background.js).
  function _processLandmarks(data) {
    if (!SignBridgeOverlay.isEnabled) return;

    lastLandmarkTime = Date.now();
    const { landmarks, landmarks2 } = data;
    const recogMode = SignBridgeMotionClassifier.getMode();

    let motionResult = { gesture: null, confidence: 0, isCommitted: false, suppressLetters: false };
    if (recogMode !== 'spell' && SignBridgeMotionClassifier.isActive()) {
      motionResult = SignBridgeMotionClassifier.addFrame(landmarks, landmarks2);
    }

    let letterResult = { gesture: 'NOTHING', confidence: 0, isCommitted: false };
    if (recogMode !== 'signs' && !motionResult.suppressLetters) {
      letterResult = SignBridgeClassifier.classify(landmarks);
    }

    const signFired = motionResult.isCommitted;
    SignBridgeOverlay.updateGesture(letterResult);

    if (landmarks) {
      noLandmarkFrames = 0;
      SignBridgeOverlay.drawSkeleton(landmarks, landmarks2);
    } else {
      noLandmarkFrames++;
      if (noLandmarkFrames > 30) {
        const cvs = document.getElementById('sb-skeleton-canvas');
        if (cvs) cvs.getContext('2d').clearRect(0, 0, cvs.width, cvs.height);
      }
    }

    if (letterResult.shouldResetBuffer) {
      const discarded = SignBridgeTranscript.resetBuffer();
      SignBridgeOverlay.flashBufferReset();
      if (discarded) console.log(TAG, `Buffer reset — discarded: "${discarded}"`);
    }

    if (signFired) {
      SignBridgeOverlay.flashSignCommit(motionResult.emoji, motionResult.ttsOutput);
      SignBridgeTranscript.addSign(motionResult.ttsOutput, motionResult.confidence, SignBridgeOverlay.ttsEnabled);
    } else if (letterResult.isCommitted) {
      const isTier1Sign = !!letterResult.top3?.[0]?.type;
      if (isTier1Sign) {
        SignBridgeOverlay.flashSignCommit(letterResult.top3[0].label?.split(' ')[0], letterResult.gesture);
      }
      SignBridgeTranscript.addGesture(letterResult.gesture, letterResult.confidence, SignBridgeOverlay.ttsEnabled);
    }
  }


  // ── Watchdog: nudge if no landmarks arrive ────────────────────────────────────

  setInterval(() => {
    if (bridgeReady && Date.now() - lastLandmarkTime > 8000) {
      SignBridgeOverlay.setCameraStatus(false, 'No hand detected');
    } else if (bridgeReady && Date.now() - lastLandmarkTime <= 8000) {
      // Only update if we're confirmed active
    }
  }, 5000);

  // ── Listen for messages from background / popup ───────────────────────────────

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === 'GET_STATUS') {
      sendResponse({ active: true, platform, bridgeReady });
      return false;
    }

    if (msg.type === 'TOGGLE_OVERLAY') {
      const toggle = document.getElementById('sb-enabled-toggle');
      if (toggle) {
        toggle.checked = msg.enabled;
        toggle.dispatchEvent(new Event('change'));
      }
    }

    if (msg.type === 'GET_TRANSCRIPT') {
      sendResponse({ text: SignBridgeTranscript.getText() });
      return false;
    }

    if (msg.type === 'CLEAR_TRANSCRIPT') {
      SignBridgeTranscript.clear();
      SignBridgeClassifier.reset();
      SignBridgeMotionClassifier.reset();
    }

    if (msg.type === 'SETTINGS_UPDATED') {
      // Settings are already handled via chrome.storage.onChanged above
    }

    // ── Messages forwarded from the offscreen document via background.js ──────
    // These mirror the window.postMessage protocol used by the old bridge.js.
    if (msg.type === 'SIGNBRIDGE_READY') {
      bridgeReady = true;
      SignBridgeOverlay.setCameraStatus(true, 'Camera Active');
      console.log(TAG, 'Offscreen bridge ready — MediaPipe is running.');
      return false;
    }

    if (msg.type === 'SIGNBRIDGE_ERROR') {
      console.error(TAG, 'Bridge error:', msg.message);
      SignBridgeOverlay.setCameraStatus(false, 'Error: ' + msg.message.slice(0, 30));
      return false;
    }

    if (msg.type === 'SIGNBRIDGE_LANDMARKS') {
      _processLandmarks(msg);
      return false;
    }
  });


  console.log(TAG, `Initialised on ${platform}`);
})();

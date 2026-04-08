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

  // ── Inject bridge.js into PAGE context ───────────────────────────────────────

  const injectBridge = () => {
    const existing = document.querySelector('script[data-sb-bridge]');
    if (existing) {
      console.log(TAG, 'Bridge already injected.');
      return;
    }

    const script = document.createElement('script');
    script.src = chrome.runtime.getURL('content/bridge.js');
    script.dataset.sbBridge = '1';
    script.onload = () => {
      console.log(TAG, 'bridge.js loaded into page context.');
      script.remove();
    };
    script.onerror = (e) => {
      console.error(TAG, 'bridge.js injection failed:', e);
      SignBridgeOverlay.setCameraStatus(false, 'Bridge Error');
    };
    (document.head || document.documentElement).appendChild(script);
  };

  injectBridge();

  // ── Listen for messages from bridge (PAGE → EXTENSION) ───────────────────────

  let bridgeReady = false;
  let lastLandmarkTime = 0;
  let noLandmarkFrames = 0;

  window.addEventListener('message', (event) => {
    // Only accept messages from the same page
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
      if (!SignBridgeOverlay.isEnabled) return;

      lastLandmarkTime = Date.now();
      const { landmarks, landmarks2 } = data;
      const recogMode = SignBridgeMotionClassifier.getMode(); // 'both'|'signs'|'spell'

      // ── Tier 2: Motion / Dynamic Sign Classifier ──────────────────────────
      let motionResult = { gesture: null, confidence: 0, isCommitted: false, suppressLetters: false };
      if (recogMode !== 'spell' && SignBridgeMotionClassifier.isActive()) {
        motionResult = SignBridgeMotionClassifier.addFrame(landmarks, landmarks2);
      }

      // ── Tier 1: Static Letter + Word Classifier ───────────────────────────
      // Suppressed during sign motion window to prevent garbled letters
      let letterResult = { gesture: 'NOTHING', confidence: 0, isCommitted: false };
      if (recogMode !== 'signs' && !motionResult.suppressLetters) {
        letterResult = SignBridgeClassifier.classify(landmarks);
      }

      // ── Priority: sign > letter ───────────────────────────────────────────
      const signFired = motionResult.isCommitted;
      const activeResult = signFired ? letterResult : letterResult; // for gesture display

      // Update gesture display (letter classifier drives the live badge)
      SignBridgeOverlay.updateGesture(letterResult);

      // ── Draw skeleton ─────────────────────────────────────────────────────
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

      // ── NOTHING cooldown → reset letter buffer ────────────────────────────
      if (letterResult.shouldResetBuffer) {
        const discarded = SignBridgeTranscript.resetBuffer();
        SignBridgeOverlay.flashBufferReset();
        if (discarded) console.log(TAG, `Buffer reset — discarded: "${discarded}"`);
      }

      // ── Commit: sign takes priority ───────────────────────────────────────
      if (signFired) {
        // Dynamic sign committed — display with teal sign animation
        SignBridgeOverlay.flashSignCommit(motionResult.emoji, motionResult.ttsOutput);
        SignBridgeTranscript.addSign(motionResult.ttsOutput, motionResult.confidence, SignBridgeOverlay.ttsEnabled);
      } else if (letterResult.isCommitted) {
        // Letter or static-sign committed by Tier 1
        const isTier1Sign = !!letterResult.top3?.[0]?.type;
        if (isTier1Sign) {
          SignBridgeOverlay.flashSignCommit(letterResult.top3[0].label?.split(' ')[0], letterResult.gesture);
        }
        SignBridgeTranscript.addGesture(letterResult.gesture, letterResult.confidence, SignBridgeOverlay.ttsEnabled);
      }
    }
  });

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
  });

  console.log(TAG, `Initialised on ${platform}`);
})();

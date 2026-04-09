/**
 * SignBridge — Overlay UI (content script context)
 *
 * Builds and manages the floating glassmorphism overlay panel injected
 * into Google Meet and Zoom pages.
 *
 * Responsibilities:
 *  - Create the full overlay DOM
 *  - Manage dragging, minimize, enable/disable
 *  - Render gesture badge + confidence meter
 *  - Draw MediaPipe skeleton on canvas
 *  - Persist position/state to chrome.storage
 */

const SignBridgeOverlay = (() => {
  'use strict';

  let rootEl = null;
  let skeletonCanvas = null;
  let skeletonCtx = null;
  let _isEnabled = true;
  let _isMinimized = false;
  let _ttsEnabled = true;
  let _wordMode = true;   // default: word mode
  let isDragging = false;
  let dragOffsetX = 0;
  let dragOffsetY = 0;

  // ── Overlay HTML Template ────────────────────────────────────────────────────

  const ZOOM_DESKTOP_BANNER = `
  <div class="sb-desktop-banner" id="sb-desktop-banner" hidden>
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
      <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>
    </svg>
    <span>Zoom desktop app detected. SignBridge supports <strong>Zoom web client</strong> only (<code>zoom.us/wc/...</code>).</span>
  </div>`;

  const NOTHING_RESET_TOAST = `
  <div class="sb-reset-toast" id="sb-reset-toast" hidden aria-live="polite">
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true">
      <polyline points="1 4 1 10 7 10"/>
      <path d="M3.51 15a9 9 0 1 0 .49-3.35"/>
    </svg>
    Buffer cleared — no hand detected
  </div>`;

  const SIGN_COMMIT_TOAST = `
  <div class="sb-sign-toast" id="sb-sign-toast" hidden aria-live="assertive">
    <span class="sb-sign-toast-emoji" id="sb-sign-toast-emoji">✋</span>
    <span class="sb-sign-toast-text" id="sb-sign-toast-text">Sign</span>
  </div>`;

  const RECOG_MODE_BAR = `
  <div class="sb-recog-bar" id="sb-recog-bar" role="group" aria-label="Recognition mode">
    <span class="sb-recog-label">Mode:</span>
    <button class="sb-recog-btn active" data-mode="both"  id="sb-mode-both">Both</button>
    <button class="sb-recog-btn"        data-mode="signs" id="sb-mode-signs">Signs</button>
    <button class="sb-recog-btn"        data-mode="spell" id="sb-mode-spell">Spell</button>
    <a class="sb-vocab-btn" id="sb-vocab-btn" title="What can I sign?">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>
      </svg>
    </a>
  </div>`;

  const TEMPLATE = `
  ${ZOOM_DESKTOP_BANNER}
  ${NOTHING_RESET_TOAST}
  ${SIGN_COMMIT_TOAST}
  <div class="sb-header" id="sb-drag-handle">
    <div class="sb-logo">
      <div class="sb-logo-icon" aria-hidden="true">✋</div>
      <div class="sb-logo-text">
        <span class="sb-brand">SignBridge</span>
        <span class="sb-tagline">ASL Recognition</span>
      </div>
    </div>
    <div class="sb-header-controls">
      <button class="sb-icon-btn" id="sb-minimize-btn" title="Minimize / Restore" aria-label="Minimize">
        <svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor">
          <rect x="1" y="6" width="12" height="2" rx="1"/>
        </svg>
      </button>
      <label class="sb-toggle" title="Enable / Disable SignBridge" aria-label="Enable SignBridge">
        <input type="checkbox" id="sb-enabled-toggle" checked>
        <span class="sb-toggle-track"><span class="sb-toggle-thumb"></span></span>
      </label>
    </div>
  </div>

  <div class="sb-body" id="sb-body">

    <!-- Camera + Skeleton Preview -->
    <div class="sb-camera-wrap" id="sb-camera-wrap">
      <video id="sb-camera-video" autoplay muted playsinline aria-hidden="true"></video>
      <canvas id="sb-skeleton-canvas" width="280" height="180" aria-label="Hand skeleton preview"></canvas>
      <div class="sb-camera-badge" id="sb-camera-badge">
        <span class="sb-badge-dot" id="sb-badge-dot"></span>
        <span id="sb-camera-label">Connecting…</span>
      </div>
    </div>

    <!-- Gesture Detection Panel -->
    <div class="sb-gesture-panel">
      <div class="sb-gesture-badge" id="sb-gesture-badge">
        <span class="sb-gesture-letter" id="sb-gesture-letter" aria-live="polite">—</span>
      </div>
      <div class="sb-gesture-details">
        <div class="sb-gesture-status" id="sb-gesture-status">Waiting for gesture…</div>
        <div class="sb-conf-bar-wrap" role="progressbar" aria-valuemin="0" aria-valuemax="100" id="sb-conf-bar-wrap">
          <div class="sb-conf-bar" id="sb-conf-bar"></div>
        </div>
        <div class="sb-conf-label">
          <span>Confidence</span>
          <span id="sb-conf-value">0%</span>
        </div>
      </div>
    </div>

    <!-- Word Building (Word Mode only) -->
    <div class="sb-word-row" id="sb-word-display" style="display:none">
      <span class="sb-word-label">Building:</span>
      <span class="sb-word-text" id="sb-word-building">…</span>
    </div>

    <!-- Transcript -->
    <div class="sb-transcript-section">
      <div class="sb-section-header">
        <span class="sb-section-title">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
            <polyline points="14 2 14 8 20 8"/>
            <line x1="16" y1="13" x2="8" y2="13"/>
            <line x1="16" y1="17" x2="8" y2="17"/>
          </svg>
          Live Transcript
        </span>
        <div class="sb-transcript-btns">
          <button class="sb-icon-btn" id="sb-copy-btn" title="Copy transcript" aria-label="Copy transcript">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <rect x="9" y="9" width="13" height="13" rx="2"/>
              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
            </svg>
          </button>
          <button class="sb-icon-btn" id="sb-clear-btn" title="Clear transcript" aria-label="Clear transcript">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <polyline points="3 6 5 6 21 6"/>
              <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>
              <path d="M10 11v6M14 11v6"/>
            </svg>
          </button>
        </div>
      </div>
      <div class="sb-transcript-panel" id="sb-transcript-panel" role="log" aria-live="polite" aria-label="ASL transcript">
        <div class="sb-transcript-empty">
          <span>Start signing to see your transcript here</span>
        </div>
      </div>
    </div>

    <!-- Footer: mode toggle + TTS -->
    <div class="sb-footer">
      <div class="sb-mode-group" role="group" aria-label="Letter or word mode">
        <button class="sb-mode-btn active" id="sb-letter-mode-btn">Letter</button>
        <button class="sb-mode-btn" id="sb-word-mode-btn">Word</button>
      </div>
      ${RECOG_MODE_BAR}
      <button class="sb-icon-btn sb-tts-btn" id="sb-tts-btn" title="Toggle speech output" aria-label="Toggle text-to-speech" aria-pressed="true">
        <svg id="sb-tts-icon-on" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
          <path d="M15.54 8.46a5 5 0 0 1 0 7.07"/>
          <path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>
        </svg>
        <svg id="sb-tts-icon-off" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="display:none">
          <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
          <line x1="23" y1="9" x2="17" y2="15"/>
          <line x1="17" y1="9" x2="23" y2="15"/>
        </svg>
      </button>
    </div>

  </div>`;

  // ── Build Overlay ────────────────────────────────────────────────────────────

  const createOverlay = () => {
    if (document.getElementById('sb-overlay')) return;

    rootEl = document.createElement('div');
    rootEl.id = 'sb-overlay';
    rootEl.setAttribute('role', 'dialog');
    rootEl.setAttribute('aria-label', 'SignBridge ASL Recognition Panel');
    rootEl.innerHTML = TEMPLATE;

    document.body.appendChild(rootEl);

    skeletonCanvas = document.getElementById('sb-skeleton-canvas');
    skeletonCtx = skeletonCanvas.getContext('2d');

    _restoreState();
    _bindDragging();
    _bindControls();

    SignBridgeTranscript.setPanel(document.getElementById('sb-transcript-panel'));
  };

  // ── Safe Chrome API wrapper ───────────────────────────────────────────────────
  // Guards against "Extension context invalidated" errors that occur when the
  // extension is reloaded while the host page (Meet/Zoom) is still open.
  // The page must be refreshed after reloading the extension to get a fresh context.

  const _safeSet = (data) => {
    try { chrome.storage.sync.set(data); } catch (_) {}
  };
  const _safeGet = (keys, cb) => {
    try { chrome.storage.sync.get(keys, cb); } catch (_) { cb({}); }
  };
  const _safeMsg = (msg) => {
    try { chrome.runtime.sendMessage(msg).catch(() => {}); } catch (_) {}
  };

  // ── Persist / Restore ────────────────────────────────────────────────────────

  const _restoreState = () => {
    _safeGet(
      ['overlayX', 'overlayY', 'overlayEnabled', 'wordMode', 'ttsEnabled'],
      (s) => {
        if (s.overlayX != null) {
          rootEl.style.right = 'auto';
          rootEl.style.bottom = 'auto';
          rootEl.style.left = _clampX(s.overlayX) + 'px';
          rootEl.style.top  = _clampY(s.overlayY) + 'px';
        }
        if (s.overlayEnabled === false) _setEnabled(false);
        if (s.wordMode) _applyWordMode(true);
        if (s.ttsEnabled === false) _applyTTS(false);
      }
    );
  };

  const _savePosition = () => {
    const r = rootEl.getBoundingClientRect();
    _safeSet({ overlayX: r.left, overlayY: r.top });
  };

  const _clampX = (x) => Math.max(0, Math.min(x, window.innerWidth  - 320));
  const _clampY = (y) => Math.max(0, Math.min(y, window.innerHeight - 100));

  // ── Dragging ─────────────────────────────────────────────────────────────────

  const _bindDragging = () => {
    const handle = document.getElementById('sb-drag-handle');

    handle.addEventListener('mousedown', (e) => {
      const tag = e.target.tagName;
      if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'LABEL' || tag === 'SVG' || tag === 'RECT' || tag === 'LINE' || tag === 'POLYGON' || tag === 'PATH') return;
      isDragging = true;
      const r = rootEl.getBoundingClientRect();
      dragOffsetX = e.clientX - r.left;
      dragOffsetY = e.clientY - r.top;
      rootEl.style.transition = 'none';
      rootEl.style.right = 'auto';
      rootEl.style.bottom = 'auto';
      e.preventDefault();
    });

    document.addEventListener('mousemove', (e) => {
      if (!isDragging) return;
      const nx = e.clientX - dragOffsetX;
      const ny = e.clientY - dragOffsetY;
      rootEl.style.left = _clampX(nx) + 'px';
      rootEl.style.top  = _clampY(ny) + 'px';
    });

    document.addEventListener('mouseup', () => {
      if (!isDragging) return;
      isDragging = false;
      rootEl.style.transition = '';
      _savePosition();
    });
  };

  // ── Control Bindings ─────────────────────────────────────────────────────────

  const _bindControls = () => {
    // Minimize
    document.getElementById('sb-minimize-btn').addEventListener('click', () => {
      _isMinimized = !_isMinimized;
      document.getElementById('sb-body').style.display = _isMinimized ? 'none' : '';
      rootEl.classList.toggle('sb-minimized', _isMinimized);
    });

    // Enable / Disable toggle
    document.getElementById('sb-enabled-toggle').addEventListener('change', (e) => {
      _setEnabled(e.target.checked);
      _safeSet({ overlayEnabled: e.target.checked });
      window.postMessage({ type: 'SIGNBRIDGE_CMD', cmd: e.target.checked ? 'resume' : 'pause' }, '*');
    });

    // Copy transcript
    document.getElementById('sb-copy-btn').addEventListener('click', async () => {
      const text = SignBridgeTranscript.getText();
      try {
        await navigator.clipboard.writeText(text);
        const btn = document.getElementById('sb-copy-btn');
        btn.style.color = '#4ade80';
        setTimeout(() => { btn.style.color = ''; }, 1500);
      } catch (_) {}
    });

    // Clear transcript
    document.getElementById('sb-clear-btn').addEventListener('click', () => {
      SignBridgeTranscript.clear();
      SignBridgeClassifier.reset();
    });

    // Letter mode
    document.getElementById('sb-letter-mode-btn').addEventListener('click', () => {
      _applyWordMode(false);
      document.getElementById('sb-letter-mode-btn').classList.add('active');
      document.getElementById('sb-word-mode-btn').classList.remove('active');
    });

    // Word mode
    document.getElementById('sb-word-mode-btn').addEventListener('click', () => {
      _applyWordMode(true);
      document.getElementById('sb-word-mode-btn').classList.add('active');
      document.getElementById('sb-letter-mode-btn').classList.remove('active');
    });

    // TTS toggle
    document.getElementById('sb-tts-btn').addEventListener('click', () => {
      _applyTTS(!_ttsEnabled);
      _safeSet({ ttsEnabled: _ttsEnabled });
      if (!_ttsEnabled) SignBridgeTTS.stop();
    });

    // Recognition mode buttons (Both / Signs / Spell)
    document.querySelectorAll('.sb-recog-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.mode;
        _safeSet({ recognitionMode: mode });
        _safeMsg({ type: 'SETTINGS_UPDATED', key: 'recognitionMode', value: mode });
        setRecogMode(mode);
      });
    });

    // Vocab help button — opens sign vocabulary as an alert for now
    const vocabBtn = document.getElementById('sb-vocab-btn');
    if (vocabBtn) {
      vocabBtn.style.cursor = 'pointer';
      vocabBtn.addEventListener('click', () => {
        fetch(chrome.runtime.getURL('assets/sign-vocab.json'))
          .then((r) => r.json())
          .then((vocab) => {
            const dynamicList = vocab.dynamic_signs.map((s) => `${s.emoji} ${s.output}: ${s.motion}`).join('\n');
            const staticList  = vocab.static_signs.map((s)  => `${s.emoji} ${s.output}: ${s.shape}`).join('\n');
            alert(`SignBridge Sign Vocabulary\n\nDynamic Signs (use motion):\n${dynamicList}\n\nStatic Signs (hold pose):\n${staticList}`);
          })
          .catch(() => alert('Sign vocabulary not loaded.'));
      });
    }
  };

  // ── State Mutators ────────────────────────────────────────────────────────────

  const _setEnabled = (enabled) => {
    _isEnabled = enabled;
    document.getElementById('sb-enabled-toggle').checked = enabled;
    rootEl.classList.toggle('sb-paused', !enabled);
    document.getElementById('sb-camera-label').textContent = enabled ? 'Camera Active' : 'Paused';
  };

  const _applyWordMode = (enabled) => {
    _wordMode = enabled;
    SignBridgeTranscript.setWordMode(enabled);
    _safeSet({ wordMode: enabled });
  };

  const _applyTTS = (enabled) => {
    _ttsEnabled = enabled;
    document.getElementById('sb-tts-icon-on').style.display  = enabled ? '' : 'none';
    document.getElementById('sb-tts-icon-off').style.display = enabled ? 'none' : '';
    document.getElementById('sb-tts-btn').setAttribute('aria-pressed', String(enabled));
  };

  // ── Public: Update Gesture Display ───────────────────────────────────────────

  const updateGesture = ({ gesture, label, confidence, stability, isCommitted }) => {
    if (!rootEl || !_isEnabled) return;

    const letterEl = document.getElementById('sb-gesture-letter');
    const statusEl = document.getElementById('sb-gesture-status');
    const barEl    = document.getElementById('sb-conf-bar');
    const valueEl  = document.getElementById('sb-conf-value');
    const badgeEl  = document.getElementById('sb-gesture-badge');

    if (!gesture || gesture === 'NOTHING') {
      letterEl.textContent = '—';
      statusEl.textContent = 'Waiting for gesture…';
      barEl.style.width = '0%';
      barEl.style.background = 'rgba(255,255,255,0.12)';
      valueEl.textContent = '0%';
      return;
    }

    letterEl.textContent = gesture;
    const labelText = label ? label : (isCommitted ? '\u2713 Committed' : `Stability: ${Math.round(stability * 100)}%`);
    statusEl.textContent = labelText;

    const pct = Math.round(confidence * 100);
    barEl.style.width = pct + '%';
    // Threshold-based colour: green ≥85%, yellow 70-84%, red <70%
    if (confidence >= 0.85)      barEl.style.background = '#4ade80';
    else if (confidence >= 0.70) barEl.style.background = '#fbbf24';
    else                         barEl.style.background = '#f87171';
    valueEl.textContent = pct + '%';

    if (isCommitted) {
      badgeEl.classList.add('sb-badge-pop');
      setTimeout(() => badgeEl.classList.remove('sb-badge-pop'), 400);
    }
  };

  // ── Public: Draw MediaPipe Skeleton ──────────────────────────────────────────

  /**
   * Draw MediaPipe hand skeleton(s) on the preview canvas.
   * landmarks  = primary hand (21 pts, purple)
   * landmarks2 = secondary hand (21 pts, teal) — optional
   */
  const drawSkeleton = (landmarks, landmarks2 = null) => {
    if (!skeletonCtx) return;

    const W = skeletonCanvas.width;
    const H = skeletonCanvas.height;
    skeletonCtx.clearRect(0, 0, W, H);

    const CONNECTIONS = [
      [0,1],[1,2],[2,3],[3,4],
      [0,5],[5,9],[9,13],[13,17],[0,17],
      [5,6],[6,7],[7,8],
      [9,10],[10,11],[11,12],
      [13,14],[14,15],[15,16],
      [17,18],[18,19],[19,20],
    ];

    const _drawHand = (lm, color, shadowColor) => {
      if (!lm) return;
      const px = (l) => l.x * W;
      const py = (l) => l.y * H;

      // Glow pass
      skeletonCtx.shadowColor = shadowColor;
      skeletonCtx.shadowBlur = 6;
      skeletonCtx.strokeStyle = color;
      skeletonCtx.lineWidth = 2;
      CONNECTIONS.forEach(([a, b]) => {
        skeletonCtx.beginPath();
        skeletonCtx.moveTo(px(lm[a]), py(lm[a]));
        skeletonCtx.lineTo(px(lm[b]), py(lm[b]));
        skeletonCtx.stroke();
      });
      skeletonCtx.shadowBlur = 0;

      // Joints
      lm.forEach((p, i) => {
        const r = i === 0 ? 5 : (i % 4 === 0 ? 4 : 3);
        skeletonCtx.beginPath();
        skeletonCtx.arc(px(p), py(p), r, 0, Math.PI * 2);
        skeletonCtx.fillStyle = i === 0 ? '#f0abfc' : (i % 4 === 0 ? '#c4b5fd' : 'rgba(196,181,253,0.75)');
        skeletonCtx.fill();
      });
    };

    const _drawHandTeal = (lm) => {
      if (!lm) return;
      const px = (l) => l.x * W;
      const py = (l) => l.y * H;
      skeletonCtx.shadowColor = '#14b8a6';
      skeletonCtx.shadowBlur = 6;
      skeletonCtx.strokeStyle = 'rgba(20, 184, 166, 0.7)';
      skeletonCtx.lineWidth = 2;
      CONNECTIONS.forEach(([a, b]) => {
        skeletonCtx.beginPath();
        skeletonCtx.moveTo(px(lm[a]), py(lm[a]));
        skeletonCtx.lineTo(px(lm[b]), py(lm[b]));
        skeletonCtx.stroke();
      });
      skeletonCtx.shadowBlur = 0;
      lm.forEach((p, i) => {
        const r = i === 0 ? 5 : (i % 4 === 0 ? 4 : 3);
        skeletonCtx.beginPath();
        skeletonCtx.arc(px(p), py(p), r, 0, Math.PI * 2);
        skeletonCtx.fillStyle = i === 0 ? '#5eead4' : (i % 4 === 0 ? '#2dd4bf' : 'rgba(45,212,191,0.75)');
        skeletonCtx.fill();
      });
    };

    _drawHand(landmarks, 'rgba(139, 92, 246, 0.7)', '#8b5cf6');
    _drawHandTeal(landmarks2);
  };

  // ── Public: Camera Status ────────────────────────────────────────────────────

  const setCameraStatus = (active, label) => {
    const dot = document.getElementById('sb-badge-dot');
    const lbl = document.getElementById('sb-camera-label');
    if (dot) dot.className = 'sb-badge-dot' + (active ? ' sb-dot-active' : ' sb-dot-waiting');
    if (lbl) lbl.textContent = label || (active ? 'Camera Active' : 'Connecting…');
  };

  /**
   * Flash the word-building row to indicate the letter buffer was reset
   * by the NOTHING gesture cooldown.
   */
  const flashBufferReset = () => {
    const toast = document.getElementById('sb-reset-toast');
    const wordRow = document.getElementById('sb-word-display');
    if (toast) {
      toast.hidden = false;
      toast.classList.add('sb-toast-visible');
      setTimeout(() => {
        toast.classList.remove('sb-toast-visible');
        setTimeout(() => { toast.hidden = true; }, 400);
      }, 2200);
    }
    if (wordRow) {
      wordRow.classList.add('sb-word-reset-flash');
      setTimeout(() => wordRow.classList.remove('sb-word-reset-flash'), 600);
    }
  };

  /**
   * Show the Zoom desktop app warning banner.
   */
  const showDesktopBanner = () => {
    const banner = document.getElementById('sb-desktop-banner');
    if (banner) banner.hidden = false;
  };

  /**
   * Flash a teal "sign committed" toast with emoji and text.
   * Called when a dynamic sign or Tier-1 whole-word sign commits.
   */
  const flashSignCommit = (emoji, text) => {
    const toast    = document.getElementById('sb-sign-toast');
    const emojiEl  = document.getElementById('sb-sign-toast-emoji');
    const textEl   = document.getElementById('sb-sign-toast-text');
    if (!toast) return;
    if (emojiEl) emojiEl.textContent = emoji  || '✋';
    if (textEl)  textEl.textContent  = text   || 'Sign';
    toast.hidden = false;
    toast.classList.add('sb-toast-visible');
    setTimeout(() => {
      toast.classList.remove('sb-toast-visible');
      setTimeout(() => { toast.hidden = true; }, 400);
    }, 2000);
  };

  /**
   * Update the recognition mode tab UI.
   * @param {'both'|'signs'|'spell'} mode
   */
  const setRecogMode = (mode) => {
    document.querySelectorAll('.sb-recog-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.mode === mode);
    });
  };

  /**
   * Set the stream for the camera preview video element.
   */
  const setVideoStream = (stream) => {
    const video = document.getElementById('sb-camera-video');
    if (video) {
      video.srcObject = stream;
      video.onloadedmetadata = () => {
        video.play().catch(e => console.error('[SignBridge] Preview play failed:', e));
      };
    }
  };

  return Object.freeze({
    createOverlay,
    updateGesture,
    drawSkeleton,
    setCameraStatus,
    setVideoStream,
    flashBufferReset,
    flashSignCommit,
    setRecogMode,
    showDesktopBanner,
    get isEnabled() { return _isEnabled; },
    get ttsEnabled() { return _ttsEnabled; },
    get wordMode()   { return _wordMode; },
  });
})();

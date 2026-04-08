/**
 * SignBridge — Popup Logic
 *
 * Handles all popup UI interactions:
 *  - Detects if current tab is Meet/Zoom (via background)
 *  - Reads/writes chrome.storage.sync for all settings
 *  - Populates voice dropdown from speechSynthesis.getVoices()
 *  - Live-updates overlay on slider/toggle change via runtime messages
 *  - Handles transcript export + clear commands
 */

'use strict';

// ── Helpers ──────────────────────────────────────────────────────────────────

const $ = (id) => document.getElementById(id);

const saveAndRelay = (key, value, msgExtra = {}) => {
  chrome.storage.sync.set({ [key]: value });
  chrome.runtime.sendMessage({ type: 'SETTINGS_UPDATED', key, value, ...msgExtra });
};

// ── Tab status check ──────────────────────────────────────────────────────────

const checkTabStatus = () => {
  chrome.runtime.sendMessage({ type: 'GET_ACTIVE_TAB_STATUS' }, (response) => {
    if (chrome.runtime.lastError) {
      setStatus(false, 'Extension Error');
      return;
    }
    if (!response || response.notMeetZoom) {
      $('not-active-banner').hidden = false;
      setStatus(false, 'Not on Meet/Zoom');
    } else if (response.active) {
      $('not-active-banner').hidden = true;
      setStatus(true, response.platform === 'meet' ? 'Google Meet' : 'Zoom');
    } else {
      setStatus(false, 'Loading…');
    }
  });
};

const setStatus = (active, label) => {
  const dot = $('status-dot');
  dot.className = 'status-dot' + (active ? ' active' : '');
  $('status-label').textContent = label;
};

// ── Load settings → populate UI ──────────────────────────────────────────────

const loadSettings = () => {
  chrome.storage.sync.get(
    ['overlayEnabled', 'confidenceThreshold', 'gestureHoldFrames', 'ttsVoice', 'ttsRate'],
    (s) => {
      // Master toggle
      if (s.overlayEnabled !== undefined) {
        $('toggle-enabled').checked = s.overlayEnabled;
      }

      // Confidence threshold (storage: 0–1 float, UI: 50–97 int)
      const confPct = Math.round((s.confidenceThreshold ?? 0.75) * 100);
      $('slider-confidence').value = confPct;
      $('conf-value-label').textContent = confPct + '%';

      // Hold frames
      const hold = s.gestureHoldFrames ?? 15;
      $('slider-hold').value = hold;
      $('hold-value-label').textContent = hold;

      // TTS rate
      const rate = s.ttsRate ?? 1.0;
      $('slider-rate').value = rate;
      $('rate-value-label').textContent = rate.toFixed(1) + '×';

      // Voice — restore after voices load
      window.__savedVoice = s.ttsVoice || '';
    }
  );
};

// ── Voice dropdown ────────────────────────────────────────────────────────────

const populateVoices = () => {
  const voices = speechSynthesis.getVoices();
  const select  = $('select-voice');

  // Clear old options (keep the default)
  while (select.options.length > 1) select.remove(1);

  voices.forEach((v) => {
    const opt = document.createElement('option');
    opt.value = v.name;
    opt.textContent = `${v.name} (${v.lang})`;
    select.appendChild(opt);
  });

  if (window.__savedVoice) select.value = window.__savedVoice;
};

speechSynthesis.onvoiceschanged = populateVoices;
// Some browsers immediately have voices
if (speechSynthesis.getVoices().length > 0) populateVoices();

// ── Event Listeners ───────────────────────────────────────────────────────────

// Master toggle
$('toggle-enabled').addEventListener('change', (e) => {
  const enabled = e.target.checked;
  saveAndRelay('overlayEnabled', enabled);
  chrome.runtime.sendMessage({ type: 'TOGGLE_OVERLAY', enabled });
});

// Confidence threshold (slider 50–97 → storage 0.50–0.97)
$('slider-confidence').addEventListener('input', (e) => {
  const pct = parseInt(e.target.value, 10);
  $('conf-value-label').textContent = pct + '%';
  saveAndRelay('confidenceThreshold', pct / 100);
});

// Gesture hold frames
$('slider-hold').addEventListener('input', (e) => {
  const n = parseInt(e.target.value, 10);
  $('hold-value-label').textContent = n;
  saveAndRelay('gestureHoldFrames', n);
});

// Voice
$('select-voice').addEventListener('change', (e) => {
  saveAndRelay('ttsVoice', e.target.value);
});

// Speech rate
$('slider-rate').addEventListener('input', (e) => {
  const rate = parseFloat(e.target.value);
  $('rate-value-label').textContent = rate.toFixed(1) + '×';
  saveAndRelay('ttsRate', rate);
});

// Export transcript
$('btn-export').addEventListener('click', () => {
  // Request transcript text from the active tab's content script
  chrome.tabs.query({ active: true, currentWindow: true }, ([tab]) => {
    if (!tab) return;
    chrome.tabs.sendMessage(tab.id, { type: 'GET_TRANSCRIPT' }, (response) => {
      if (chrome.runtime.lastError || !response) return;
      const text = response.text || '';
      const blob = new Blob([text], { type: 'text/plain' });
      const url  = URL.createObjectURL(blob);
      const a    = document.createElement('a');
      a.href = url;
      a.download = `signbridge-transcript-${new Date().toISOString().slice(0,10)}.txt`;
      a.click();
      URL.revokeObjectURL(url);
    });
  });
});

// Clear transcript
$('btn-clear').addEventListener('click', () => {
  chrome.tabs.query({ active: true, currentWindow: true }, ([tab]) => {
    if (!tab) return;
    chrome.tabs.sendMessage(tab.id, { type: 'CLEAR_TRANSCRIPT' }).catch(() => {});
  });
  $('btn-clear').textContent = '✓ Cleared';
  setTimeout(() => { $('btn-clear').innerHTML = `
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
      <polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>
    </svg> Clear Transcript`; }, 1500);
});

// ── Init ─────────────────────────────────────────────────────────────────────

loadSettings();
checkTabStatus();

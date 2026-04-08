/**
 * SignBridge — Transcript Module (content script context)
 *
 * Manages the rolling transcript panel:
 *  - Letter mode: each committed gesture appends immediately
 *  - Word mode: letters accumulate; TTS fires on SPACE gesture
 *  - Auto-scroll, copy, clear, timestamps
 */

const SignBridgeTranscript = (() => {
  'use strict';

  let panelEl = null;      // #sb-transcript-panel DOM node
  let wordMode = true;     // default: word mode
  let currentWord = '';
  const MAX_ENTRIES = 120;
  const entries = [];

  // ── Word frequency list for correction pass ──────────────────────────────────

  let wordSet = new Set();

  // Load wordlist asynchronously
  fetch(chrome.runtime.getURL('assets/wordlist.json'))
    .then((r) => r.json())
    .then((list) => { wordSet = new Set(list.map((w) => w.toLowerCase())); })
    .catch(() => { /* wordlist unavailable — correction pass is no-op */ });

  /**
   * Levenshtein distance between two strings (max cap for performance).
   * Returns Infinity if distance exceeds `cap`.
   */
  const _lev = (a, b, cap = 2) => {
    if (Math.abs(a.length - b.length) > cap) return Infinity;
    const m = a.length, n = b.length;
    const dp = Array.from({ length: m + 1 }, (_, i) =>
      Array.from({ length: n + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0))
    );
    for (let i = 1; i <= m; i++) {
      for (let j = 1; j <= n; j++) {
        dp[i][j] = a[i-1] === b[j-1]
          ? dp[i-1][j-1]
          : 1 + Math.min(dp[i-1][j], dp[i][j-1], dp[i-1][j-1]);
        if (dp[i][j] > cap) return Infinity; // early exit
      }
    }
    return dp[m][n];
  };

  /**
   * Word correction pass:
   *  1. Exact match in wordSet → return as-is
   *  2. Levenshtein distance 1 for short words (≤5 chars), 2 for longer
   *  3. No match → return original
   *
   * @param {string} raw — uppercase letter string like "HELLO"
   * @returns {{ corrected: string, wasCorrected: boolean }}
   */
  const _correctWord = (raw) => {
    if (wordSet.size === 0) return { corrected: raw, wasCorrected: false };
    const lower = raw.toLowerCase();
    if (wordSet.has(lower)) return { corrected: raw, wasCorrected: false };

    const maxDist = raw.length <= 5 ? 1 : 2;
    let bestWord = null;
    let bestDist = Infinity;

    for (const w of wordSet) {
      const d = _lev(lower, w, maxDist);
      if (d < bestDist) {
        bestDist = d;
        bestWord = w;
        if (d === 1 && raw.length <= 5) break; // good enough early exit for short words
      }
    }

    if (bestWord && bestDist <= maxDist) {
      return { corrected: bestWord.toUpperCase(), wasCorrected: true };
    }
    return { corrected: raw, wasCorrected: false };
  };

  // ── Container Registration ──────────────────────────────────────────────────

  const setPanel = (el) => { panelEl = el; };

  // ── Core Logic ──────────────────────────────────────────────────────────────

  /**
   * Receives a committed gesture string from the classifier.
   * Handles letter/word mode, DEL, SPACE, and fires TTS.
   * @param {string} gesture - e.g. "A", "SPACE", "DEL", "NOTHING"
   * @param {number} confidence - 0–1
   * @param {boolean} ttsEnabled
   */
  const addGesture = (gesture, confidence, ttsEnabled = true) => {
    if (gesture === 'NOTHING') return;

    // Static whole-word signs (from Tier 1 classifier) — output word directly
    const TIER1_SIGNS = new Set(['ILY', 'GOOD', 'BAD', 'HELP', 'FINE']);
    if (TIER1_SIGNS.has(gesture)) {
      const labels = { ILY: '🤟 I Love You', GOOD: '👍 Good', BAD: '👎 Bad', HELP: '🆘 Help', FINE: '👌 Fine' };
      _appendEntry(labels[gesture] || gesture, confidence, 'sign');
      if (ttsEnabled) SignBridgeTTS.speak(labels[gesture]?.replace(/[^\w\s]/g,'').trim() || gesture);
      return;
    }

    if (wordMode) {
      _handleWordMode(gesture, confidence, ttsEnabled);
    } else {
      _handleLetterMode(gesture, confidence, ttsEnabled);
    }
  };

  /**
   * Commits a dynamic whole-word sign from the motion classifier.
   * Bypasses fingerspelling logic and word-correction pass entirely.
   * @param {string} ttsOutput - e.g. "Hello", "Thank you"
   * @param {number} confidence
   * @param {boolean} ttsEnabled
   */
  const addSign = (ttsOutput, confidence, ttsEnabled = true) => {
    if (!ttsOutput) return;
    _appendEntry(ttsOutput, confidence, 'sign');
    if (ttsEnabled) SignBridgeTTS.speak(ttsOutput);
  };

  const _handleLetterMode = (gesture, confidence, ttsEnabled) => {
    if (gesture === 'DEL') {
      _removeLastEntry();
      return;
    }
    const displayText = gesture === 'SPACE' ? '·' : gesture;
    _appendEntry(displayText, confidence, 'letter');
    if (ttsEnabled && gesture !== 'SPACE') {
      SignBridgeTTS.speak(gesture);
    }
  };

  const _handleWordMode = (gesture, confidence, ttsEnabled) => {
    if (gesture === 'SPACE') {
      if (currentWord.length > 0) {
        // ── Word correction pass ─────────────────────────────────────────────
        const { corrected, wasCorrected } = _correctWord(currentWord);
        const typeLabel = wasCorrected ? 'word corrected' : 'word';
        _appendEntry(corrected, confidence, typeLabel);
        if (ttsEnabled) SignBridgeTTS.speak(corrected.toLowerCase());
        currentWord = '';
        _updateWordPreview();
      }
    } else if (gesture === 'DEL') {
      currentWord = currentWord.slice(0, -1);
      _updateWordPreview();
      if (ttsEnabled && currentWord.length === 0) {
        SignBridgeTTS.speak('deleted');
      }
    } else {
      currentWord += gesture;
      _updateWordPreview();
      // In word mode, only speak the individual letter (silent accumulation is optional)
      // We speak each letter so user gets audio feedback while building
      if (ttsEnabled) SignBridgeTTS.speak(gesture);
    }
  };

  // ── DOM Helpers ─────────────────────────────────────────────────────────────

  const _appendEntry = (text, confidence, type) => {
    const entry = {
      text,
      confidence: Math.round(confidence * 100),
      type,
      time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
    };
    entries.push(entry);
    if (entries.length > MAX_ENTRIES) entries.shift();

    if (!panelEl) return;

    // Remove empty-state placeholder
    const emptyEl = panelEl.querySelector('.sb-transcript-empty');
    if (emptyEl) emptyEl.remove();

    const el = document.createElement('div');
    el.className = `sb-transcript-entry sb-entry-${type.split(' ')[0]}`;
    if (type === 'word corrected') el.classList.add('sb-entry-corrected');
    el.innerHTML = `
      <span class="sb-entry-text">${_escape(text)}</span>
      ${type === 'word corrected' ? '<span class="sb-corrected-badge" title="Auto-corrected">\u2713 fixed</span>' : ''}
      <span class="sb-entry-meta">
        <span class="sb-entry-conf">${entry.confidence}%</span>
        <span class="sb-entry-time">${entry.time}</span>
      </span>
    `;

    panelEl.appendChild(el);
    panelEl.scrollTop = panelEl.scrollHeight;

    // Animate in
    el.animate(
      [
        { opacity: 0, transform: 'translateY(6px)' },
        { opacity: 1, transform: 'translateY(0)' },
      ],
      { duration: 250, easing: 'ease-out', fill: 'forwards' }
    );
  };

  const _removeLastEntry = () => {
    entries.pop();
    if (!panelEl) return;
    const last = panelEl.querySelector('.sb-transcript-entry:last-child');
    if (last) last.remove();
    if (panelEl.children.length === 0) _showEmpty();
  };

  const _showEmpty = () => {
    if (!panelEl) return;
    panelEl.innerHTML = `
      <div class="sb-transcript-empty">
        <span>Transcript cleared — start signing!</span>
      </div>
    `;
  };

  const _updateWordPreview = () => {
    const preview = document.getElementById('sb-word-building');
    if (preview) preview.textContent = currentWord || '…';
  };

  const _escape = (str) =>
    str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  // ── Public Controls ─────────────────────────────────────────────────────────

  /**
   * Resets the current letter buffer (triggered by NOTHING cooldown).
   * Returns the discarded buffer string for logging.
   */
  const resetBuffer = () => {
    const discarded = currentWord;
    currentWord = '';
    _updateWordPreview();
    return discarded;
  };

  const clear = () => {
    entries.length = 0;
    currentWord = '';
    _updateWordPreview();
    _showEmpty();
  };

  const getText = () =>
    entries.map(e => e.text).join(wordMode ? ' ' : '');

  const setWordMode = (enabled) => {
    wordMode = enabled;
    currentWord = '';
    _updateWordPreview();
    const wd = document.getElementById('sb-word-display');
    if (wd) wd.style.display = enabled ? 'flex' : 'none';
  };

  const getCurrentBuffer = () => currentWord;

  return Object.freeze({ setPanel, addGesture, addSign, resetBuffer, clear, getText, setWordMode, getCurrentBuffer });
})();

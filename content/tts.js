/**
 * SignBridge — TTS Module (content script context)
 *
 * Wraps the Web Speech API to speak detected ASL gestures.
 * - Debounced to prevent spam
 * - Respects user voice/rate settings from chrome.storage
 * - Cooldown prevents re-speaking the same letter immediately
 */

const SignBridgeTTS = (() => {
  'use strict';

  let selectedVoice = null;
  let speechRate = 1.0;
  let isSpeaking = false;
  let lastText = '';
  let lastSpeakTime = 0;

  const COOLDOWN_MS = 800;        // min ms between any speech
  const SAME_COOLDOWN_MS = 3000; // min ms before repeating same text

  // ── Settings Loading ────────────────────────────────────────────────────────

  const applySettings = (settings) => {
    if (settings.ttsRate !== undefined) speechRate = settings.ttsRate;
    if (settings.ttsVoice) {
      const voices = speechSynthesis.getVoices();
      selectedVoice = voices.find(v => v.name === settings.ttsVoice) || null;
    }
  };

  const loadSettings = () => {
    chrome.storage.sync.get(['ttsVoice', 'ttsRate'], applySettings);
  };

  // Voices load asynchronously in Chrome
  if (speechSynthesis.getVoices().length === 0) {
    speechSynthesis.addEventListener('voiceschanged', loadSettings, { once: true });
  } else {
    loadSettings();
  }

  chrome.storage.onChanged.addListener((changes) => {
    if (changes.ttsRate) speechRate = changes.ttsRate.newValue;
    if (changes.ttsVoice) {
      const voices = speechSynthesis.getVoices();
      selectedVoice = voices.find(v => v.name === changes.ttsVoice.newValue) || null;
    }
  });

  // ── Public API ──────────────────────────────────────────────────────────────

  /**
   * Speak the provided text, subject to cooldown rules.
   * @param {string} text
   */
  const speak = (text) => {
    const now = Date.now();
    if (now - lastSpeakTime < COOLDOWN_MS) return;
    if (text === lastText && now - lastSpeakTime < SAME_COOLDOWN_MS) return;

    speechSynthesis.cancel();

    const utterance = new SpeechSynthesisUtterance(text);
    utterance.voice = selectedVoice;
    utterance.rate = speechRate;
    utterance.pitch = 1.05;
    utterance.volume = 1.0;

    utterance.onstart = () => { isSpeaking = true; };
    utterance.onend = () => { isSpeaking = false; };
    utterance.onerror = () => { isSpeaking = false; };

    speechSynthesis.speak(utterance);
    lastText = text;
    lastSpeakTime = now;
  };

  const stop = () => {
    speechSynthesis.cancel();
    isSpeaking = false;
  };

  const getVoices = () => speechSynthesis.getVoices();

  return Object.freeze({ speak, stop, getVoices, get isSpeaking() { return isSpeaking; } });
})();

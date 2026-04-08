/**
 * SignBridge — Background Service Worker
 *
 * Responsibilities:
 *  - Set default settings on install
 *  - Detect Meet / Zoom tabs and notify content script
 *  - Relay toggle commands from popup → content script
 *  - Badge management to show active state
 */

'use strict';

// ─── Default Settings ────────────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === 'install') {
    chrome.storage.sync.set({
      overlayEnabled: true,
      ttsEnabled: true,
      ttsRate: 1.0,
      ttsVoice: null,
      confidenceThreshold: 0.75,
      wordMode: true,           // default: word mode (letters accumulate → TTS on SPACE)
      gestureHoldFrames: 12,    // frames a gesture must hold before committing
      nothingResetFrames: 20,   // consecutive NOTHING frames before buffer resets
    });
    console.log('[SignBridge] Extension installed — defaults set.');
  }
});

// ─── Tab Detection ───────────────────────────────────────────────────────────

const MEET_PATTERN = 'meet.google.com';
const ZOOM_PATTERN = 'zoom.us';

/** Set of tabIds where SignBridge is active */
const activeTabs = new Set();

function isSignBridgeTab(url) {
  if (!url) return false;
  return url.includes(MEET_PATTERN) || url.includes(ZOOM_PATTERN);
}

function getPlatform(url) {
  if (url.includes(MEET_PATTERN)) return 'meet';
  if (url.includes(ZOOM_PATTERN)) return 'zoom';
  return null;
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete') return;
  if (!isSignBridgeTab(tab.url)) return;

  activeTabs.add(tabId);
  updateBadge(tabId, true);

  // Notify content script the tab is ready
  chrome.tabs.sendMessage(tabId, {
    type: 'TAB_ACTIVATED',
    platform: getPlatform(tab.url),
  }).catch(() => {
    // Content script may not be loaded yet — that's fine, it self-initialises
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  activeTabs.delete(tabId);
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  chrome.tabs.get(tabId, (tab) => {
    if (chrome.runtime.lastError) return;
    if (isSignBridgeTab(tab.url)) {
      updateBadge(tabId, true);
    } else {
      chrome.action.setBadgeText({ text: '', tabId });
    }
  });
});

// ─── Badge ───────────────────────────────────────────────────────────────────

function updateBadge(tabId, active) {
  chrome.action.setBadgeText({ text: active ? 'ON' : '', tabId });
  chrome.action.setBadgeBackgroundColor({ color: active ? '#8b5cf6' : '#6b7280', tabId });
}

// ─── Message Relay ───────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {

  // Popup → background: query current tab status
  if (msg.type === 'GET_ACTIVE_TAB_STATUS') {
    chrome.tabs.query({ active: true, currentWindow: true }, ([tab]) => {
      if (!tab || !isSignBridgeTab(tab.url)) {
        sendResponse({ active: false, notMeetZoom: true });
        return;
      }
      chrome.tabs.sendMessage(tab.id, { type: 'GET_STATUS' }, (response) => {
        if (chrome.runtime.lastError) {
          sendResponse({ active: false });
          return;
        }
        sendResponse(response || { active: false });
      });
    });
    return true; // async response
  }

  // Popup → content: toggle overlay
  if (msg.type === 'TOGGLE_OVERLAY') {
    chrome.tabs.query({ active: true, currentWindow: true }, ([tab]) => {
      if (tab) {
        chrome.tabs.sendMessage(tab.id, msg).catch(() => {});
      }
    });
    return false;
  }

  // Popup → content: update settings live
  if (msg.type === 'SETTINGS_UPDATED') {
    chrome.tabs.query({ active: true, currentWindow: true }, ([tab]) => {
      if (tab) {
        chrome.tabs.sendMessage(tab.id, msg).catch(() => {});
      }
    });
    return false;
  }
});

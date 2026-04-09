/**
 * SignBridge — ASL Geometric Classifier (content script context)
 *
 * Pure-JavaScript, zero-model ASL hand-shape classifier.
 * Input:  21 MediaPipe hand landmarks [ {x, y, z}, … ]
 * Output: { gesture, confidence, stability, isCommitted, top3 }
 *
 * Strategy:
 *  1. Normalise landmarks relative to wrist + hand scale
 *  2. Compute per-finger extension state (binary) and bend degree
 *  3. Compute inter-landmark distances for fine discrimination
 *  4. Run rule set → candidate list with scores
 *  5. Temporal smoothing over a sliding window of recent frames
 *  6. Commit only when gesture is stable above threshold for N frames
 */

const SignBridgeClassifier = (() => {
  'use strict';

  // ── Landmark Index Constants ────────────────────────────────────────────────

  // Wrist
  const WRIST = 0;
  // Thumb: CMC(1) MCP(2) IP(3) TIP(4)
  const THUMB_TIP = 4, THUMB_IP = 3, THUMB_MCP = 2, THUMB_CMC = 1;
  // Index: MCP(5) PIP(6) DIP(7) TIP(8)
  const INDEX_MCP = 5, INDEX_PIP = 6, INDEX_TIP = 8;
  // Middle: MCP(9) PIP(10) DIP(11) TIP(12)
  const MIDDLE_MCP = 9, MIDDLE_PIP = 10, MIDDLE_TIP = 12;
  // Ring: MCP(13) PIP(14) DIP(15) TIP(16)
  const RING_MCP = 13, RING_PIP = 14, RING_TIP = 16;
  // Pinky: MCP(17) PIP(18) DIP(19) TIP(20)
  const PINKY_MCP = 17, PINKY_PIP = 18, PINKY_TIP = 20;

  // ── Math Helpers ────────────────────────────────────────────────────────────

  const dist = (a, b) =>
    Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2);

  const dist2d = (a, b) =>
    Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2);

  /** Normalise landmarks: wrist = origin, scale = wrist→middle_mcp distance */
  const normalise = (lm) => {
    const w = lm[WRIST];
    const scale = dist(w, lm[MIDDLE_MCP]) || 1;
    return lm.map((p) => ({
      x: (p.x - w.x) / scale,
      y: (p.y - w.y) / scale,
      z: (p.z - w.z) / scale,
    }));
  };

  /**
   * Is a finger (1–4) extended?
   * Heuristic: fingertip is farther from wrist than PIP joint.
   */
  const isExtended = (lm, tipIdx, pipIdx) =>
    dist(lm[tipIdx], lm[WRIST]) > dist(lm[pipIdx], lm[WRIST]) * 1.05;

  /**
   * Is the thumb extended?
   * Compare tip distance from wrist vs MCP distance (thumb sweeps laterally).
   */
  const isThumbExtended = (lm) =>
    dist(lm[THUMB_TIP], lm[WRIST]) > dist(lm[THUMB_MCP], lm[WRIST]) * 1.15;

  /** Returns [thumb, index, middle, ring, pinky] extension booleans */
  const fingerStates = (lm) => [
    isThumbExtended(lm),
    isExtended(lm, INDEX_TIP,  INDEX_PIP),
    isExtended(lm, MIDDLE_TIP, MIDDLE_PIP),
    isExtended(lm, RING_TIP,   RING_PIP),
    isExtended(lm, PINKY_TIP,  PINKY_PIP),
  ];

  const wristZone = (y) => {
    if (y < 0.30) return 'top';
    if (y < 0.40) return 'forehead';
    if (y < 0.55) return 'chin';
    if (y < 0.72) return 'chest';
    return 'low';
  };

  // ── Rule Engine ──────────────────────────────────────────────────────────────

  /**
   * Returns an array of { gesture, score } candidates sorted desc by score.
   */
  const runRules = (raw) => {
    const lm = normalise(raw);
    const [th, ix, mi, ri, pi] = fingerStates(lm);

    // Key distances (normalised space)
    const thumbIdx  = dist2d(lm[THUMB_TIP], lm[INDEX_TIP]);
    const thumbMid  = dist2d(lm[THUMB_TIP], lm[MIDDLE_TIP]);
    const thumbRing = dist2d(lm[THUMB_TIP], lm[RING_TIP]);
    const thumbPink = dist2d(lm[THUMB_TIP], lm[PINKY_TIP]);
    const idxMid    = dist2d(lm[INDEX_TIP], lm[MIDDLE_TIP]);
    const idxPipY   = lm[INDEX_PIP].y;    // +y = below wrist in normalised
    const idxTipY   = lm[INDEX_TIP].y;
    const midTipY   = lm[MIDDLE_TIP].y;
    const thumbTipY = lm[THUMB_TIP].y;
    const thumbTipX = lm[THUMB_TIP].x;
    const idxTipX   = lm[INDEX_TIP].x;
    const startZone = wristZone(raw[WRIST].y); // use raw y for absolute zone

    const c = []; // candidates

    // ════════════════════════════════════════════════════════════════════════
    // STATIC WHOLE-WORD SIGNS (Tier 1) — checked first, take priority
    // ════════════════════════════════════════════════════════════════════════

    // ── ILY (I Love You): thumb + index + pinky simultaneously extended ──
    // Distinct from Y (no index) and L (no pinky)
    if (th && ix && !mi && !ri && pi && thumbPink > 0.45) {
      c.push({ gesture: 'ILY', score: 0.91, type: 'sign', label: '🤟 I Love You' });
    }

    // ── GOOD: thumbs up — only thumb extended, pointing upward ──
    if (th && !ix && !mi && !ri && !pi && thumbTipY < lm[WRIST].y - 0.1) {
      // In normalised space, thumbTipY < 0 means thumb is pointing UP (above wrist)
      c.push({ gesture: 'GOOD', score: 0.88, type: 'sign', label: '👍 Good' });
    }

    // ── BAD: thumbs down — thumb extended but pointing downward ──
    if (th && !ix && !mi && !ri && !pi && thumbTipY > 0.1) {
      // thumbTipY > 0 in normalised space means thumb tip is BELOW wrist = thumbs down
      c.push({ gesture: 'BAD', score: 0.84, type: 'sign', label: '👎 Bad' });
    }

    // ── HELP: A-hand (thumb up on flat palm) — approximated as thumb + index extended ──
    // In practice: only thumb extended with palm facing up (similar to L but palm rotated)
    if (th && ix && !mi && !ri && !pi && thumbMid > 0.40) {
      // L shape but thumb more vertical relative to index
      if (Math.abs(thumbTipX) < 0.15) { // thumb more vertical than lateral
        c.push({ gesture: 'HELP', score: 0.78, type: 'sign', label: '🆘 Help' });
      }
    }

    // ── FINE: open hand, thumb touches chest (approximated as thumb + all 4 fingers) ──
    if (th && ix && mi && ri && pi) {
      // Distinguish from SPACE: FINE has thumb tucked slightly more toward palm
      // Use thumb-to-index distance as discriminator
      if (thumbIdx > 0.30 && thumbIdx < 0.65) {
        c.push({ gesture: 'FINE', score: 0.76, type: 'sign', label: '👌 Fine' });
      }
    }

    // ── WATER (W-hand: 3 fingers up, thumb+pinky curled) ──
    if (!th && ix && mi && ri && !pi) {
      if (idxMid > 0.15 && midTipY < lm[WRIST].y) {
         c.push({ gesture: 'WATER', score: 0.85, type: 'sign', label: '💧 Water' });
      }
    }

    // ── MOTHER (Open hand, thumb near chin) ──
    if (th && ix && mi && ri && pi && startZone === 'chin') {
      c.push({ gesture: 'MOTHER', score: 0.82, type: 'sign', label: '👩 Mother' });
    }

    // ── FATHER (Open hand, thumb near forehead) ──
    if (th && ix && mi && ri && pi && startZone === 'forehead') {
      c.push({ gesture: 'FATHER', score: 0.82, type: 'sign', label: '👨 Father' });
    }

    // ════════════════════════════════════════════════════════════════════════
    // LETTER RULES
    // ════════════════════════════════════════════════════════════════════════

    // ── A: curled fist, thumb resting on side (not fully extended or touching) ──
    if (!ix && !mi && !ri && !pi) {
      if (!th) {
        c.push({ gesture: 'A', score: 0.82 });
        c.push({ gesture: 'S', score: 0.78 }); // S is similar, thumb position key
      } else if (thumbTipY < lm[INDEX_PIP].y) { // thumb up-ish above fist
        c.push({ gesture: 'A', score: 0.84 });
      }
    }

    // ── B: all 4 extended, thumb tucked ──
    if (!th && ix && mi && ri && pi) {
      c.push({ gesture: 'B', score: 0.88 });
    }

    // ── C: curved C shape — nothing fully extended, gap at thumb-idx ──
    if (!ix && !mi && !ri && !pi && thumbIdx > 0.25 && thumbIdx < 0.85) {
      c.push({ gesture: 'C', score: 0.80 });
      c.push({ gesture: 'O', score: 0.65 });
    }

    // ── D: index up, others curled, thumb touching middle ──
    if (ix && !mi && !ri && !pi) {
      if (thumbMid < 0.22) {
        c.push({ gesture: 'D', score: 0.83 });
      } else if (th) {
        c.push({ gesture: 'L', score: 0.88 }); // L = index + thumb out
      } else {
        c.push({ gesture: 'G', score: 0.78 });
        c.push({ gesture: 'D', score: 0.72 });
      }
    }

    // ── E: all bent, thumb tucked under fingers ──
    if (!ix && !mi && !ri && !pi && !th && thumbIdx < 0.35) {
      c.push({ gesture: 'E', score: 0.80 });
    }

    // ── F: index + thumb pinch circle, middle/ring/pinky up ──
    if (!ix && mi && ri && pi && thumbIdx < 0.20) {
      c.push({ gesture: 'F', score: 0.83 });
    }

    // ── G: index pointing sideways (x-axis), thumb parallel ──
    if (ix && !mi && !ri && !pi) {
      const isLateral = Math.abs(idxTipX - lm[INDEX_MCP].x) > 0.4;
      if (isLateral) c.push({ gesture: 'G', score: 0.80 });
    }

    // ── H: index + middle extended laterally / horizontally ──
    if (ix && mi && !ri && !pi && !th) {
      const xSpread = Math.abs(idxTipX - lm[MIDDLE_TIP].x);
      if (xSpread > 0.15) c.push({ gesture: 'H', score: 0.80 });
    }

    // ── I: pinky only up ──
    if (!ix && !mi && !ri && pi && !th) {
      c.push({ gesture: 'I', score: 0.88 });
    }

    // ── K: index + middle up, thumb between them (pointing up) ──
    if (ix && mi && !ri && !pi && th) {
      if (thumbIdx < 0.30 || thumbMid < 0.30) {
        c.push({ gesture: 'K', score: 0.82 });
      } else if (idxMid > 0.22) {
        c.push({ gesture: 'V', score: 0.86 }); // spread = V
      } else {
        c.push({ gesture: 'U', score: 0.84 }); // together = U
      }
    }

    // ── L: index up + thumb out (L shape), rest curled ──
    if (ix && !mi && !ri && !pi && th) {
      c.push({ gesture: 'L', score: 0.90 });
    }

    // ── M: index+middle+ring bent over thumb ──
    if (!ix && !mi && !ri && !pi && !th) {
      // Distinguish M vs N vs E by thumb tip position
      if (thumbTipY > lm[RING_PIP].y) {
        c.push({ gesture: 'M', score: 0.76 });
      } else if (thumbTipY > lm[MIDDLE_PIP].y) {
        c.push({ gesture: 'N', score: 0.76 });
      } else {
        c.push({ gesture: 'E', score: 0.75 });
        c.push({ gesture: 'S', score: 0.72 });
      }
    }

    // ── O: all fingertips touching thumb tip ──
    if (!ix && !mi && !ri && !pi && thumbIdx < 0.18) {
      c.push({ gesture: 'O', score: 0.85 });
    }

    // ── P: index + middle pointing downward ──
    if (ix && mi && !ri && !pi) {
      if (idxTipY > idxPipY + 0.15) { // tips below PIPs in normal space
        c.push({ gesture: 'P', score: 0.78 });
      }
    }

    // ── Q: index pointing downward, thumb out ──
    if (ix && !mi && !ri && !pi && th) {
      if (idxTipY > lm[INDEX_MCP].y + 0.2) {
        c.push({ gesture: 'Q', score: 0.78 });
      }
    }

    // ── R: index + middle crossed (overlapping) ──
    if (ix && mi && !ri && !pi && !th) {
      if (idxMid < 0.10) {
        c.push({ gesture: 'R', score: 0.80 });
      } else if (idxMid < 0.20) {
        c.push({ gesture: 'U', score: 0.82 });
      } else {
        c.push({ gesture: 'V', score: 0.85 });
      }
    }

    // ── S: tight fist, thumb over curled fingers ──
    if (!ix && !mi && !ri && !pi && !th) {
      if (thumbTipY < lm[INDEX_PIP].y && thumbIdx < 0.45) {
        c.push({ gesture: 'S', score: 0.80 });
        c.push({ gesture: 'A', score: 0.70 });
      }
    }

    // ── T: thumb between index and middle (thumb visible at top of fist) ──
    if (!ix && !mi && !ri && !pi) {
      if (th && thumbTipY < lm[INDEX_PIP].y && thumbIdx < 0.30) {
        c.push({ gesture: 'T', score: 0.78 });
      }
    }

    // ── U: index + middle up, together ──
    if (ix && mi && !ri && !pi && !th && idxMid < 0.18) {
      c.push({ gesture: 'U', score: 0.84 });
    }

    // ── V: index + middle up, spread (peace sign) ──
    if (ix && mi && !ri && !pi && idxMid > 0.22) {
      c.push({ gesture: 'V', score: 0.87 });
    }

    // ── W: index + middle + ring up, spread ──
    if (ix && mi && ri && !pi && !th) {
      c.push({ gesture: 'W', score: 0.88 });
    }

    // ── X: index hooked (partially extended, bent at DIP) ──
    if (!mi && !ri && !pi && !th) {
      const idxDipDist = dist(lm[INDEX_TIP], lm[WRIST]);
      const idxPipDist = dist(lm[INDEX_PIP], lm[WRIST]);
      if (idxDipDist > idxPipDist && idxDipDist < idxPipDist * 1.4) {
        c.push({ gesture: 'X', score: 0.75 });
      }
    }

    // ── Y: thumb + pinky out, rest curled ──
    if (!ix && !mi && !ri && pi && th && thumbPink > 0.50) {
      c.push({ gesture: 'Y', score: 0.90 });
    }

    // ── SPACE: open hand — all 5 extended ──
    if (th && ix && mi && ri && pi) {
      c.push({ gesture: 'SPACE', score: 0.88 });
    }

    // ── DEL: closed-fist then flick — approximate as tight fist ──
    // (gesture is distinguished in temporal dimension by rapid change from A/S to open)

    if (c.length === 0) c.push({ gesture: 'NOTHING', score: 0.50 });

    return c.sort((a, b) => b.score - a.score);
  };

  // ── Temporal Smoothing ───────────────────────────────────────────────────────

  let confidenceThreshold = 0.75;
  let gestureHoldFrames = 12;   // default hold duration (was 15)
  const NOTHING_RESET_THRESHOLD = 20; // consecutive NOTHING frames before buffer reset

  const history = [];       // rolling window of top gesture strings
  let lastCommitted = null;
  let lastCommitTime = 0;
  let nothingStreak = 0;    // consecutive frames of NOTHING
  const COMMIT_COOLDOWN_MS = 1100;

  /**
   * Main classify entry point.
   * @param {Array} landmarks - 21 raw MediaPipe landmarks or null
   * @returns {{ gesture, confidence, stability, isCommitted, top3 }}
   */
  const classify = (landmarks) => {
    if (!landmarks || landmarks.length < 21) {
      return { gesture: 'NOTHING', confidence: 0, stability: 0, isCommitted: false, top3: [] };
    }

    let candidates;
    try {
      candidates = runRules(landmarks);
    } catch (e) {
      console.error('[SignBridgeClassifier]', e);
      return { gesture: 'NOTHING', confidence: 0, stability: 0, isCommitted: false, top3: [] };
    }

    const topGesture = candidates[0].gesture;
    const topLabel   = candidates[0].label || null;
    const rawScore   = candidates[0].score;

    // Sliding window
    history.push(topGesture);
    if (history.length > gestureHoldFrames) history.shift();

    // Stability = how often top gesture appears in window
    const freq = history.reduce((acc, g) => acc + (g === topGesture ? 1 : 0), 0);
    const stability = freq / history.length;
    const confidence = rawScore * stability;

    const now = Date.now();
    const sameCooldownOk = topGesture !== lastCommitted || now - lastCommitTime > COMMIT_COOLDOWN_MS;
    const isCommitted =
      topGesture !== 'NOTHING' &&
      stability >= 0.70 &&
      confidence >= confidenceThreshold &&
      sameCooldownOk;

    if (isCommitted) {
      lastCommitted = topGesture;
      lastCommitTime = now;
    }

    // ── NOTHING streak tracking ─────────────────────────────────────────────
    let shouldResetBuffer = false;
    if (topGesture === 'NOTHING') {
      nothingStreak++;
      if (nothingStreak === NOTHING_RESET_THRESHOLD) {
        shouldResetBuffer = true; // signal once (not every frame) at the threshold
      }
    } else {
      nothingStreak = 0;
    }

    return {
      gesture: topGesture,
      label: topLabel,
      confidence,
      stability,
      isCommitted,
      shouldResetBuffer,
      nothingStreak,
      top3: candidates.slice(0, 3),
    };
  };

  const setConfidenceThreshold = (v) => { confidenceThreshold = v; };
  const setHoldFrames = (n) => { gestureHoldFrames = n; };
  const reset = () => { history.length = 0; lastCommitted = null; };

  return Object.freeze({ classify, setConfidenceThreshold, setHoldFrames, reset });
})();

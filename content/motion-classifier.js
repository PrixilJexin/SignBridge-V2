/**
 * SignBridge — Motion Classifier (content script context)
 *
 * Tier 2: Dynamic / Whole-Word ASL Sign Recognition
 *
 * Architecture:
 *  - Maintains a 30-frame ring buffer of landmark data (both hands)
 *  - Each frame: extracts wrist trajectory features + finger states
 *  - Matches against sign-patterns.json templates using a scored rule engine
 *  - Fires a committed sign when confidence ≥ 0.72, then clears buffer
 *
 * Motion taxonomy:
 *  LATERAL      dominant Δx, low Δy   (HELLO, WHERE, DONT_KNOW)
 *  UPWARD       dominant -Δy           (UNDERSTAND)
 *  DOWNWARD     dominant +Δy           (THANK_YOU, STOP, SAD)
 *  CIRCULAR     cross-product sign     (PLEASE, SORRY, HAPPY, FAMILY)
 *  OSCILLATE_X  lateral reversals ≥ 2  (NO, WHAT, WHERE, WAIT)
 *  OSCILLATE_Y  vertical reversals ≥ 2 (YES, EAT, WATER, SCHOOL)
 *  DIAGONAL     mixed Δx + Δy         (AGAIN, YOUR)
 *  STATIONARY   low displacement       (MY, PHONE, LOVE)
 *
 * Output per frame:
 *  { gesture, ttsOutput, emoji, confidence, isCommitted, suppressLetters }
 */

const SignBridgeMotionClassifier = (() => {
  'use strict';

  // ── Constants ────────────────────────────────────────────────────────────────

  const RING_SIZE      = 30;    // frames in buffer
  const MIN_FRAMES     = 8;     // minimum for a match attempt
  const SIGN_COOLDOWN  = 1500;  // ms between commits
  const MIN_CONFIDENCE = 0.72;  // score threshold
  const SUPPRESS_WINDOW = 800;  // ms after commit to suppress letter classifier

  // ── State ────────────────────────────────────────────────────────────────────

  const buffer = [];              // ring buffer of { landmarks, landmarks2, ts }
  let patterns = null;            // loaded from sign-patterns.json
  let lastCommitTime = 0;
  let lastCommittedSign = null;
  let suppressUntil = 0;          // timestamp until letter classifier is suppressed
  let recognitionMode = 'both';   // 'both' | 'signs' | 'spell'

  // Candidate tracking — build up evidence across frames
  let candidateSign = null;
  let candidateFrames = 0;
  const CANDIDATE_HOLD = 3;       // frames candidate must persist before commit

  // ── Load patterns ────────────────────────────────────────────────────────────

  fetch(chrome.runtime.getURL('assets/sign-patterns.json'))
    .then((r) => r.json())
    .then((p) => {
      patterns = p;
      console.log('[SignBridgeMotion] Loaded', Object.keys(p).length, 'sign patterns.');
    })
    .catch(() => {
      console.warn('[SignBridgeMotion] sign-patterns.json not found — motion classifier inactive.');
    });

  // ── Math helpers ─────────────────────────────────────────────────────────────

  const dist2 = (a, b) => Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2);

  // ── Finger state extraction ───────────────────────────────────────────────────
  // (mirror of classifier.js logic, standalone for the worker)

  const fingerStates = (lm) => {
    if (!lm || lm.length < 21) return { th: false, ix: false, mi: false, ri: false, pi: false };
    const w = lm[0];
    return {
      th: dist2(lm[4], w) > dist2(lm[2], w) * 1.15,
      ix: dist2(lm[8], w) > dist2(lm[6], w) * 1.05,
      mi: dist2(lm[12], w) > dist2(lm[10], w) * 1.05,
      ri: dist2(lm[16], w) > dist2(lm[14], w) * 1.05,
      pi: dist2(lm[20], w) > dist2(lm[18], w) * 1.05,
    };
  };

  // ── Wrist zone classification ─────────────────────────────────────────────────
  // MediaPipe y=0 is top of frame, y=1 is bottom.
  // For a typical webcam (user faces camera), forehead ≈ y < 0.35, chest ≈ y > 0.60

  const wristZone = (y) => {
    if (y < 0.30) return 'top';
    if (y < 0.40) return 'forehead';
    if (y < 0.55) return 'chin';
    if (y < 0.72) return 'chest';
    return 'low';
  };

  // ── Trajectory feature extraction ────────────────────────────────────────────

  const extractFeatures = (frames) => {
    if (frames.length < MIN_FRAMES) return null;

    const first = frames[0];
    const last  = frames[frames.length - 1];
    const lm0   = first.landmarks;
    const lmN   = last.landmarks;
    if (!lm0 || !lmN) return null;

    const w0 = lm0[0]; // wrist at start
    const wN = lmN[0]; // wrist at end

    // ── Displacement ──────────────────────────────────────────────────────────
    const dx = wN.x - w0.x;
    const dy = wN.y - w0.y;
    const displacement = Math.hypot(dx, dy);

    // ── Velocity vectors ──────────────────────────────────────────────────────
    const velocities = [];
    for (let i = 1; i < frames.length; i++) {
      const pa = frames[i - 1].landmarks;
      const pb = frames[i].landmarks;
      if (!pa || !pb) continue;
      velocities.push({
        x: pb[0].x - pa[0].x,
        y: pb[0].y - pa[0].y,
      });
    }

    if (velocities.length < 4) return null;

    // ── Path length ───────────────────────────────────────────────────────────
    const pathLength = velocities.reduce((s, v) => s + Math.hypot(v.x, v.y), 0);

    // ── Oscillation detection ─────────────────────────────────────────────────
    // Count direction reversals independently on each axis
    let xReversals = 0, yReversals = 0;
    let lastXSign = Math.sign(velocities[0].x);
    let lastYSign = Math.sign(velocities[0].y);

    for (const v of velocities) {
      const xs = Math.sign(v.x);
      const ys = Math.sign(v.y);
      if (xs !== 0 && xs !== lastXSign) { xReversals++; lastXSign = xs; }
      if (ys !== 0 && ys !== lastYSign) { yReversals++; lastYSign = ys; }
    }

    const oscillatesX = xReversals >= 2;
    const oscillatesY = yReversals >= 2;
    const oscillates  = oscillatesX || oscillatesY;

    // ── Circular motion ───────────────────────────────────────────────────────
    // 2D cross product of consecutive velocity vectors: v1×v2 = vx1*vy2 - vy1*vx2
    const crosses = [];
    for (let i = 0; i + 1 < velocities.length; i++) {
      const v1 = velocities[i], v2 = velocities[i + 1];
      const cross = v1.x * v2.y - v1.y * v2.x;
      if (Math.abs(cross) > 0.00003) crosses.push(cross);
    }
    let isCircular = false;
    if (crosses.length >= 5) {
      const pos = crosses.filter(c => c > 0).length;
      const neg = crosses.filter(c => c < 0).length;
      isCircular = Math.max(pos, neg) / crosses.length > 0.62;
    }

    // ── Dominant motion axis ──────────────────────────────────────────────────
    const absDx = Math.abs(dx);
    const absDy = Math.abs(dy);
    let motionAxis = 'STATIONARY';

    if (displacement >= 0.03) {
      if (isCircular) {
        motionAxis = 'CIRCULAR';
      } else if (oscillatesX && absDx > absDy) {
        motionAxis = 'OSCILLATE_X';
      } else if (oscillatesY && absDy > absDx) {
        motionAxis = 'OSCILLATE_Y';
      } else if (absDx > absDy * 1.6) {
        motionAxis = 'LATERAL';
      } else if (absDy > absDx * 1.6) {
        motionAxis = dy > 0 ? 'DOWNWARD' : 'UPWARD';
      } else {
        motionAxis = 'DIAGONAL';
      }
    }

    // ── Start/end posture ─────────────────────────────────────────────────────
    const postureStart = fingerStates(lm0);
    const postureEnd   = fingerStates(lmN);
    const startZone    = wristZone(w0.y);

    // ── Two-hand convergence ──────────────────────────────────────────────────
    let twoHandConverge = false;
    const h2_0 = first.landmarks2;
    const h2_N = last.landmarks2;
    if (h2_0 && h2_N && h2_0.length >= 1 && h2_N.length >= 1) {
      const startSep = dist2(lm0[0], h2_0[0]);
      const endSep   = dist2(lmN[0], h2_N[0]);
      twoHandConverge = startSep - endSep > 0.06;
    }

    return {
      dx, dy, displacement, pathLength,
      oscillates, oscillatesX, oscillatesY,
      isCircular, motionAxis,
      postureStart, postureEnd, startZone,
      twoHandConverge,
      frameCount: frames.length,
    };
  };

  // ── Pattern scoring ───────────────────────────────────────────────────────────

  const scorePattern = (feat, pat) => {
    if (!feat) return 0;
    let score = 0;

    // 1. Posture match (35% weight)
    if (pat.posture) {
      const keys = ['th', 'ix', 'mi', 'ri', 'pi'];
      const defined = keys.filter((k) => pat.posture[k] !== undefined);
      if (defined.length > 0) {
        const matches = defined.filter((k) => pat.posture[k] === feat.postureStart[k]).length;
        score += (matches / defined.length) * 0.35;
      }
    }

    // 2. Motion axis (30% weight) — hard requirement
    if (pat.motionAxes) {
      if (pat.motionAxes.includes(feat.motionAxis)) {
        score += 0.30;
      } else {
        score -= 0.20; // penalise wrong axis strongly
      }
    }

    // 3. Displacement (10% weight)
    if (pat.minDisplacement !== undefined) {
      if (feat.displacement >= pat.minDisplacement) score += 0.10;
      else score -= 0.08;
    }
    if (pat.maxDisplacement !== undefined) {
      if (feat.displacement > pat.maxDisplacement) score -= 0.10;
    }

    // 4. Oscillation match (8%)
    if (pat.oscillate !== undefined) {
      score += (pat.oscillate === feat.oscillates) ? 0.08 : -0.05;
    }

    // 5. Circular match (8%)
    if (pat.circular !== undefined) {
      score += (pat.circular === feat.isCircular) ? 0.08 : -0.05;
    }

    // 6. Start zone (12% weight, penalise mismatch)
    if (pat.startZone) {
      const zones = Array.isArray(pat.startZone) ? pat.startZone : [pat.startZone];
      if (zones.includes(feat.startZone)) {
        score += 0.12;
      } else {
        // Adjacent zones get partial credit
        const adjacencyPenalty = zones.some((z) =>
          (z === 'forehead' && feat.startZone === 'chin') ||
          (z === 'chin' && (feat.startZone === 'forehead' || feat.startZone === 'chest')) ||
          (z === 'chest' && feat.startZone === 'chin')
        ) ? -0.04 : -0.12;
        score += adjacencyPenalty;
      }
    }

    // 7. Two-hand convergence bonus/penalty
    if (pat.twoHandConverge) {
      score += feat.twoHandConverge ? 0.08 : -0.04;
    }

    // 8. Frame count sanity
    if (pat.frameRange) {
      const [mn, mx] = pat.frameRange;
      if (feat.frameCount < mn || feat.frameCount > mx) score -= 0.05;
    }

    return Math.max(0, Math.min(1, score));
  };

  // ── Main entry point ──────────────────────────────────────────────────────────

  /**
   * Called every frame with new landmark data.
   * @param {Array|null} landmarks  — primary hand (21 points)
   * @param {Array|null} landmarks2 — secondary hand (21 points), may be null
   * @returns {{ gesture, ttsOutput, emoji, confidence, isCommitted, suppressLetters }}
   */
  const addFrame = (landmarks, landmarks2) => {
    buffer.push({ landmarks, landmarks2, ts: Date.now() });
    if (buffer.length > RING_SIZE) buffer.shift();

    const now = Date.now();
    const suppressLetters = now < suppressUntil;

    // Return early if inactive or cooling down
    if (!patterns || buffer.length < MIN_FRAMES) {
      return { gesture: null, confidence: 0, isCommitted: false, suppressLetters };
    }
    if (now - lastCommitTime < SIGN_COOLDOWN) {
      return { gesture: null, confidence: 0, isCommitted: false, suppressLetters };
    }

    // Skip if no meaningful motion yet (avoid wasting CPU on static hands)
    const wristNow   = buffer[buffer.length - 1].landmarks?.[0];
    const wristPrev  = buffer[Math.max(0, buffer.length - 8)].landmarks?.[0];
    if (wristNow && wristPrev) {
      const recentDisp = dist2(wristNow, wristPrev);
      if (recentDisp < 0.015 && candidateSign === null) {
        return { gesture: null, confidence: 0, isCommitted: false, suppressLetters };
      }
    }

    // Try matching at multiple window sizes (larger first for better context)
    let bestSign = null;
    let bestScore = 0;

    for (const windowSize of [28, 22, 16, 12, 8]) {
      if (buffer.length < windowSize) continue;
      const window = buffer.slice(-windowSize);
      const feat = extractFeatures(window);
      if (!feat || feat.displacement < 0.025) continue;

      for (const [name, pat] of Object.entries(patterns)) {
        const s = scorePattern(feat, pat);
        if (s > bestScore) {
          bestScore = s;
          bestSign = { gesture: name, ttsOutput: pat.ttsOutput, emoji: pat.emoji || '✋' };
        }
      }
    }

    // Candidate persistence — require N consecutive frames of same top match
    if (bestSign && bestScore >= MIN_CONFIDENCE - 0.08) {
      if (bestSign.gesture === candidateSign) {
        candidateFrames++;
      } else {
        candidateSign = bestSign.gesture;
        candidateFrames = 1;
      }
    } else {
      candidateSign = null;
      candidateFrames = 0;
    }

    const isCommitted = (
      bestSign !== null &&
      bestScore >= MIN_CONFIDENCE &&
      candidateFrames >= CANDIDATE_HOLD
    );

    if (isCommitted) {
      lastCommitTime = now;
      lastCommittedSign = bestSign.gesture;
      suppressUntil = now + SUPPRESS_WINDOW;
      buffer.length = 0; // reset after commit
      candidateSign = null;
      candidateFrames = 0;
    }

    return {
      gesture:        bestSign?.gesture   || null,
      ttsOutput:      bestSign?.ttsOutput || null,
      emoji:          bestSign?.emoji     || null,
      confidence:     bestScore,
      isCommitted,
      suppressLetters: isCommitted || (now < suppressUntil),
    };
  };

  // ── Public API ────────────────────────────────────────────────────────────────

  const setMode = (mode) => { recognitionMode = mode; };
  const getMode = () => recognitionMode;
  const isActive = () => recognitionMode !== 'spell';
  const reset = () => {
    buffer.length = 0;
    candidateSign = null;
    candidateFrames = 0;
    suppressUntil = 0;
  };

  return Object.freeze({ addFrame, setMode, getMode, isActive, reset });
})();

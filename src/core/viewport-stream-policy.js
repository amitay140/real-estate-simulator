/**
 * src/core/viewport-stream-policy.js
 * Pure shared binary framing, adaptive quality control, and pointer-movement
 * throttling policy for the in-app human-gate remote viewport (Tier 1).
 * Zero DOM/Node-specific dependencies so it runs identically in browser & server.
 */

export const VIEWPORT_FRAME_HEADER_BYTES = 16;

export const QUALITY_PROFILES = Object.freeze({
  high: Object.freeze({
    tier: 'high',
    quality: 65,
    maxWidth: 960,
    maxHeight: 600,
    everyNthFrame: 2
  }),
  medium: Object.freeze({
    tier: 'medium',
    quality: 48,
    maxWidth: 800,
    maxHeight: 500,
    everyNthFrame: 3
  }),
  low: Object.freeze({
    tier: 'low',
    quality: 32,
    maxWidth: 640,
    maxHeight: 400,
    everyNthFrame: 4
  })
});

/**
 * Encodes a JPEG frame with a compact 16-byte big-endian binary header:
 *   [0..3]  Uint32  frameId
 *   [4..5]  Uint16  logicalWidth
 *   [6..7]  Uint16  logicalHeight
 *   [8..15] Float64 sentAtMs
 *   [16..]  raw JPEG bytes
 *
 * @param {{ frameId: number, width: number, height: number, timestamp: number, jpegBytes: Uint8Array }} frame
 * @returns {Uint8Array}
 */
export function encodeViewportFrameBinary(frame) {
  const payload = frame?.jpegBytes instanceof Uint8Array
    ? frame.jpegBytes
    : new Uint8Array(0);
  const out = new Uint8Array(VIEWPORT_FRAME_HEADER_BYTES + payload.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, Math.max(0, Math.round(Number(frame?.frameId) || 0)) >>> 0, false);
  view.setUint16(4, Math.max(0, Math.min(65535, Math.round(Number(frame?.width) || 0))), false);
  view.setUint16(6, Math.max(0, Math.min(65535, Math.round(Number(frame?.height) || 0))), false);
  view.setFloat64(8, Number(frame?.timestamp) || 0, false);
  out.set(payload, VIEWPORT_FRAME_HEADER_BYTES);
  return out;
}

/**
 * Decodes a 16-byte binary viewport frame header + raw JPEG slice.
 * @param {ArrayBuffer | ArrayBufferView} raw
 * @returns {{ frameId: number, width: number, height: number, timestamp: number, jpegBytes: Uint8Array } | null}
 */
export function decodeViewportFrameBinary(raw) {
  /** @type {Uint8Array | null} */
  let bytes = null;
  if (raw instanceof ArrayBuffer) {
    bytes = new Uint8Array(raw);
  } else if (ArrayBuffer.isView(raw)) {
    bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (!bytes || bytes.byteLength <= VIEWPORT_FRAME_HEADER_BYTES) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, VIEWPORT_FRAME_HEADER_BYTES);
  const frameId = view.getUint32(0, false);
  const width = view.getUint16(4, false);
  const height = view.getUint16(6, false);
  const timestamp = view.getFloat64(8, false);
  const jpegBytes = bytes.subarray(VIEWPORT_FRAME_HEADER_BYTES);
  return { frameId, width, height, timestamp, jpegBytes };
}

/**
 * Creates a hysteresis-stabilized adaptive quality controller driven by client ACK RTT.
 * Starts at `'medium'` so slow links get fast first-paint immediately, and upgrades
 * to `'high'` within a few fast ACKs on LAN/localhost.
 *
 * @param {{ initialTier?: 'high'|'medium'|'low', cooldownMs?: number }} [opts]
 */
export function createAdaptiveQualityController(opts = {}) {
  const initialTier = opts.initialTier && QUALITY_PROFILES[opts.initialTier] ? opts.initialTier : 'medium';
  const cooldownMs = Number(opts.cooldownMs) > 0 ? Math.round(Number(opts.cooldownMs)) : 1500;

  /** @type {'high'|'medium'|'low'} */
  let currentTier = initialTier;
  let emaRttMs = 0;
  let samples = 0;
  let slowStreak = 0;
  let fastStreak = 0;
  let lastSwitchAtMs = 0;

  /**
   * Records a measured frame round-trip (server send -> client decode -> server ACK).
   * @param {number} rttMs
   * @param {number} [nowMs]
   * @returns {{ changed: boolean, tier: 'high'|'medium'|'low', profile: (typeof QUALITY_PROFILES)['high'|'medium'|'low'], emaRttMs: number }}
   */
  function recordAck(rttMs, nowMs = Date.now()) {
    const cleanRtt = Math.max(0, Math.min(30000, Number(rttMs) || 0));
    samples++;
    emaRttMs = samples === 1 ? cleanRtt : (emaRttMs * 0.65 + cleanRtt * 0.35);

    const canSwitch = lastSwitchAtMs === 0 || (nowMs - lastSwitchAtMs) >= cooldownMs;
    /** @type {'high'|'medium'|'low'} */
    let nextTier = currentTier;

    if (currentTier === 'high') {
      if (cleanRtt >= 420 || emaRttMs >= 200) {
        slowStreak++;
        fastStreak = 0;
      } else {
        slowStreak = 0;
      }
      if (canSwitch && (cleanRtt >= 600 || slowStreak >= 2)) {
        nextTier = emaRttMs >= 380 || cleanRtt >= 600 ? 'low' : 'medium';
      }
    } else if (currentTier === 'medium') {
      if (cleanRtt >= 550 || emaRttMs >= 340) {
        slowStreak++;
        fastStreak = 0;
      } else if (cleanRtt <= 110 && emaRttMs <= 120) {
        fastStreak++;
        slowStreak = 0;
      } else {
        slowStreak = 0;
        fastStreak = 0;
      }
      if (canSwitch && (cleanRtt >= 750 || slowStreak >= 2)) {
        nextTier = 'low';
      } else if (canSwitch && fastStreak >= 3) {
        nextTier = 'high';
      }
    } else {
      // currentTier === 'low'
      if (cleanRtt <= 200 && emaRttMs <= 220) {
        fastStreak++;
        slowStreak = 0;
      } else {
        fastStreak = 0;
      }
      if (canSwitch && fastStreak >= 4) {
        nextTier = emaRttMs <= 95 ? 'high' : 'medium';
      }
    }

    const changed = nextTier !== currentTier;
    if (changed) {
      currentTier = nextTier;
      lastSwitchAtMs = nowMs;
      slowStreak = 0;
      fastStreak = 0;
    }

    return {
      changed,
      tier: currentTier,
      profile: QUALITY_PROFILES[currentTier],
      emaRttMs: Math.round(emaRttMs)
    };
  }

  return {
    recordAck,
    getProfile: () => QUALITY_PROFILES[currentTier],
    getState: () => ({
      tier: currentTier,
      emaRttMs: Math.round(emaRttMs),
      samples,
      profile: QUALITY_PROFILES[currentTier]
    })
  };
}

/**
 * Computes pointermove throttling thresholds based on active drag state and link RTT.
 * Idle hover moves are aggressively throttled to avoid triggering full-frame hover repaints
 * and saturating slow links; active drags (e.g. CAPTCHA sliders) stay smooth and responsive.
 *
 * @param {{ isDragging: boolean, rttMs?: number }} params
 * @returns {{ minIntervalMs: number, minDistancePx: number }}
 */
export function getPointerMoveThrottle({ isDragging, rttMs = 0 }) {
  const rtt = Math.max(0, Number(rttMs) || 0);
  if (isDragging) {
    if (rtt >= 300) return { minIntervalMs: 50, minDistancePx: 4 };
    if (rtt >= 140) return { minIntervalMs: 35, minDistancePx: 3 };
    return { minIntervalMs: 25, minDistancePx: 2 };
  }
  // Idle hover (no button held)
  if (rtt >= 300) return { minIntervalMs: 240, minDistancePx: 22 };
  if (rtt >= 140) return { minIntervalMs: 170, minDistancePx: 16 };
  return { minIntervalMs: 120, minDistancePx: 12 };
}

/**
 * Decides whether a pointermove event should be emitted to the remote browser.
 * @param {{
 *   x: number,
 *   y: number,
 *   nowMs: number,
 *   isDragging: boolean,
 *   rttMs?: number,
 *   lastSent: { x: number, y: number, atMs: number } | null
 * }} args
 * @returns {boolean}
 */
export function shouldEmitPointerMove({ x, y, nowMs, isDragging, rttMs = 0, lastSent }) {
  if (!lastSent) return true;
  const { minIntervalMs, minDistancePx } = getPointerMoveThrottle({ isDragging, rttMs });
  const elapsed = nowMs - lastSent.atMs;
  if (elapsed < minIntervalMs) return false;
  const dist = Math.hypot(x - lastSent.x, y - lastSent.y);
  return dist >= minDistancePx;
}

/**
 * Coalesces consecutive `move` events in an input batch while preserving ordering
 * around all non-move events (`down`, `up`, `wheel`, keyboard, paste).
 * @param {any[]} events
 * @returns {any[]}
 */
export function coalesceConsecutiveMoves(events) {
  if (!Array.isArray(events) || events.length <= 1) {
    return Array.isArray(events) ? events.slice() : [];
  }
  const out = [];
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    const prev = out.length > 0 ? out[out.length - 1] : null;
    if (ev?.type === 'move' && prev?.type === 'move') {
      out[out.length - 1] = ev;
    } else {
      out.push(ev);
    }
  }
  return out;
}

export default {
  VIEWPORT_FRAME_HEADER_BYTES,
  QUALITY_PROFILES,
  encodeViewportFrameBinary,
  decodeViewportFrameBinary,
  createAdaptiveQualityController,
  getPointerMoveThrottle,
  shouldEmitPointerMove,
  coalesceConsecutiveMoves
};

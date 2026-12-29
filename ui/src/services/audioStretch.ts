/**
 * Pure client-side DSP helpers for the Story Timeline Voice-Over workflow:
 * 1. Pitch-preserving WSOLA time-stretch (instant local Fit with zero re-synth)
 * 2. BS.1770-style gated loudness normalization + -1.0 dBFS peak ceiling
 * 3. Waveform peak extraction for timeline lanes
 * 4. PCM16 WAV encoding (mono & stereo)
 *
 * Intentionally free of React/DOM imports so Node unit tests exercise it directly.
 */

export const MIN_FIT_STRETCH = 0.75;
export const MAX_FIT_STRETCH = 1.6;

export function clampFitStretch(factor: number): number {
  if (!Number.isFinite(factor) || factor <= 0) return 1.0;
  return Math.round(Math.max(MIN_FIT_STRETCH, Math.min(MAX_FIT_STRETCH, factor)) * 100) / 100;
}

/**
 * Pitch-preserving Waveform Similarity Overlap-Add (WSOLA) time-stretcher.
 * `speed > 1` shortens duration (faster speech) without raising pitch.
 * `speed < 1` lengthens duration (slower speech) without lowering pitch.
 */
export function wsolaTimeStretch(
  input: Float32Array,
  sampleRate: number,
  speed: number
): Float32Array {
  const safeRate = Math.max(8000, Math.round(Number.isFinite(sampleRate) ? sampleRate : 24000));
  const safeSpeed = clampFitStretch(speed);
  if (input.length === 0) return new Float32Array(0);
  if (Math.abs(safeSpeed - 1.0) < 0.005) {
    return Float32Array.from(input);
  }

  const targetLen = Math.max(1, Math.round(input.length / safeSpeed));
  // Ensure window is an even number around 40ms with 50% overlap (hopOut = window / 2).
  let windowSize = Math.round(safeRate * 0.04);
  if (windowSize % 2 !== 0) windowSize += 1;
  windowSize = Math.max(256, Math.min(windowSize, input.length));
  if (input.length < windowSize * 2) {
    // Very short clips: simple linear resample avoids window boundary artifacts.
    const out = new Float32Array(targetLen);
    for (let i = 0; i < targetLen; i++) {
      const pos = (i * (input.length - 1)) / Math.max(1, targetLen - 1);
      const lo = Math.floor(pos);
      const hi = Math.min(input.length - 1, lo + 1);
      const frac = pos - lo;
      out[i] = input[lo] * (1 - frac) + input[hi] * frac;
    }
    return out;
  }

  const hopOut = windowSize / 2;
  const searchRadius = Math.max(32, Math.round(safeRate * 0.012));

  // Raised-cosine Hann window satisfies COLA cleanly at 50% overlap.
  const hann = new Float32Array(windowSize);
  for (let i = 0; i < windowSize; i++) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (windowSize - 1)));
  }

  const output = new Float32Array(targetLen + windowSize);
  const weight = new Float32Array(targetLen + windowSize);

  // Copy initial grain directly.
  for (let i = 0; i < windowSize; i++) {
    output[i] += input[i] * hann[i];
    weight[i] += hann[i];
  }

  let prevInPos = 0;
  let outPos = hopOut;
  const maxStart = input.length - windowSize;

  while (outPos < targetLen) {
    const nominalInPos = Math.min(maxStart, Math.round(outPos * safeSpeed));
    const expectedCont = Math.min(maxStart, prevInPos + hopOut);

    const searchMin = Math.max(0, nominalInPos - searchRadius);
    const searchMax = Math.min(maxStart, nominalInPos + searchRadius);

    // Search in stride-2 steps for speed, matching overlap region against natural continuation.
    let bestPos = nominalInPos;
    let bestScore = -Infinity;
    for (let cand = searchMin; cand <= searchMax; cand += 2) {
      let num = 0;
      let denA = 0;
      let denB = 0;
      for (let j = 0; j < hopOut; j += 2) {
        const a = input[expectedCont + j];
        const b = input[cand + j];
        num += a * b;
        denA += a * a;
        denB += b * b;
      }
      const denom = Math.sqrt(denA * denB) + 1e-8;
      const score = num / denom;
      if (score > bestScore) {
        bestScore = score;
        bestPos = cand;
      }
    }

    for (let i = 0; i < windowSize; i++) {
      const idx = outPos + i;
      output[idx] += input[bestPos + i] * hann[i];
      weight[idx] += hann[i];
    }

    prevInPos = bestPos;
    outPos += hopOut;
  }

  const result = new Float32Array(targetLen);
  for (let i = 0; i < targetLen; i++) {
    const w = weight[i];
    const v = w > 1e-4 ? output[i] / w : output[i];
    result[i] = Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0;
  }
  return result;
}

/** Simple 2-stage K-weighting approximation matching ITU-R BS.1770 shape. */
function applyKWeightingFilter(samples: Float32Array, sampleRate: number): Float32Array {
  const sr = Math.max(8000, sampleRate);
  // Stage 1: high-shelf +4 dB at 1681 Hz
  const f0Shelf = 1681.97445;
  const gainDb = 3.99984385;
  const kShelf = Math.tan((Math.PI * f0Shelf) / sr);
  const vh = Math.pow(10, gainDb / 20);
  const vb = Math.pow(vh, 0.49966677);
  const a0Shelf = 1 + kShelf / 0.70717523 + kShelf * kShelf;
  const sb0 = (vh + (vb * kShelf) / 0.70717523 + kShelf * kShelf) / a0Shelf;
  const sb1 = (2 * (kShelf * kShelf - vh)) / a0Shelf;
  const sb2 = (vh - (vb * kShelf) / 0.70717523 + kShelf * kShelf) / a0Shelf;
  const sa1 = (2 * (kShelf * kShelf - 1)) / a0Shelf;
  const sa2 = (1 - kShelf / 0.70717523 + kShelf * kShelf) / a0Shelf;

  // Stage 2: RLB high-pass at 38.135 Hz
  const f0Hp = 38.13547;
  const kHp = Math.tan((Math.PI * f0Hp) / sr);
  const a0Hp = 1 + kHp / 0.50032704 + kHp * kHp;
  const hb0 = 1 / a0Hp;
  const hb1 = -2 / a0Hp;
  const hb2 = 1 / a0Hp;
  const ha1 = (2 * (kHp * kHp - 1)) / a0Hp;
  const ha2 = (1 - kHp / 0.50032704 + kHp * kHp) / a0Hp;

  const out = new Float32Array(samples.length);
  let sx1 = 0,
    sx2 = 0,
    sy1 = 0,
    sy2 = 0;
  let hx1 = 0,
    hx2 = 0,
    hy1 = 0,
    hy2 = 0;
  for (let i = 0; i < samples.length; i++) {
    const x0 = Number.isFinite(samples[i]) ? samples[i] : 0;
    const s = sb0 * x0 + sb1 * sx1 + sb2 * sx2 - sa1 * sy1 - sa2 * sy2;
    sx2 = sx1;
    sx1 = x0;
    sy2 = sy1;
    sy1 = s;

    const h = hb0 * s + hb1 * hx1 + hb2 * hx2 - ha1 * hy1 - ha2 * hy2;
    hx2 = hx1;
    hx1 = s;
    hy2 = hy1;
    hy1 = h;
    out[i] = h;
  }
  return out;
}

/** Estimate integrated gated loudness (LUFS) for stereo Float32 channels. */
export function measureStereoLufs(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number
): number {
  const len = Math.min(left.length, right.length);
  if (len === 0) return -70;
  const kl = applyKWeightingFilter(left.subarray(0, len), sampleRate);
  const kr = applyKWeightingFilter(right.subarray(0, len), sampleRate);

  const blockSize = Math.max(128, Math.round(sampleRate * 0.4));
  const step = Math.max(64, Math.round(sampleRate * 0.1));
  const blocks: number[] = [];
  for (let start = 0; start + blockSize <= len; start += step) {
    let sumSq = 0;
    for (let i = start; i < start + blockSize; i++) {
      sumSq += kl[i] * kl[i] + kr[i] * kr[i];
    }
    const z = sumSq / blockSize;
    const lufs = -0.691 + 10 * Math.log10(Math.max(1e-12, z));
    if (lufs > -70) blocks.push(z);
  }
  if (blocks.length === 0) {
    // Fallback for short clips (< 400ms).
    let sumSq = 0;
    for (let i = 0; i < len; i++) {
      sumSq += kl[i] * kl[i] + kr[i] * kr[i];
    }
    return -0.691 + 10 * Math.log10(Math.max(1e-12, sumSq / len));
  }

  const absMean = blocks.reduce((a, b) => a + b, 0) / blocks.length;
  const relThreshold = absMean * Math.pow(10, -10 / 10);
  const gated = blocks.filter((z) => z >= relThreshold);
  const finalMean =
    gated.length > 0 ? gated.reduce((a, b) => a + b, 0) / gated.length : absMean;
  return -0.691 + 10 * Math.log10(Math.max(1e-12, finalMean));
}

/**
 * Normalize stereo buffers toward `targetLufs` (e.g. -14, -16, -23) with a
 * soft-knee peak ceiling at -1.0 dBFS so mixes never hard-clip.
 */
export function applyLoudnessTarget(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  targetLufs: number | null
): { left: Float32Array; right: Float32Array; measuredLufs: number; appliedGainDb: number } {
  const len = Math.min(left.length, right.length);
  const measuredLufs = measureStereoLufs(left, right, sampleRate);
  if (targetLufs === null || !Number.isFinite(targetLufs) || measuredLufs <= -65) {
    return {
      left: Float32Array.from(left.subarray(0, len)),
      right: Float32Array.from(right.subarray(0, len)),
      measuredLufs,
      appliedGainDb: 0,
    };
  }

  const rawGainDb = targetLufs - measuredLufs;
  const appliedGainDb = Math.max(-24, Math.min(24, rawGainDb));
  const linearGain = Math.pow(10, appliedGainDb / 20);
  const ceiling = Math.pow(10, -1.0 / 20); // -1.0 dBFS (~0.89125)

  const outL = new Float32Array(len);
  const outR = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    outL[i] = softLimitSample(left[i] * linearGain, ceiling);
    outR[i] = softLimitSample(right[i] * linearGain, ceiling);
  }
  return { left: outL, right: outR, measuredLufs, appliedGainDb };
}

function softLimitSample(sample: number, ceiling: number): number {
  if (!Number.isFinite(sample)) return 0;
  const knee = ceiling * 0.85;
  const abs = Math.abs(sample);
  if (abs <= knee) return sample;
  const sign = sample < 0 ? -1 : 1;
  const excess = (abs - knee) / Math.max(1e-6, ceiling - knee);
  const compressed = knee + (ceiling - knee) * Math.tanh(excess);
  return sign * Math.min(ceiling, compressed);
}

/** Downsample a Float32 channel into normalized [0, 1] peak bars for UI display. */
export function computeWaveformPeaksFromChannel(
  samples: Float32Array,
  barCount = 128
): number[] {
  const safeBars = Math.max(16, Math.min(512, Math.round(barCount)));
  if (samples.length === 0) return new Array(safeBars).fill(0);
  const bucket = samples.length / safeBars;
  const peaks: number[] = [];
  let maxPeak = 0.001;
  for (let b = 0; b < safeBars; b++) {
    const start = Math.floor(b * bucket);
    const end = Math.min(samples.length, Math.max(start + 1, Math.floor((b + 1) * bucket)));
    let p = 0;
    for (let i = start; i < end; i++) {
      const v = Math.abs(samples[i]);
      if (v > p) p = v;
    }
    peaks.push(p);
    if (p > maxPeak) maxPeak = p;
  }
  return peaks.map((p) => Math.max(0.03, Math.min(1, p / maxPeak)));
}

/** Encode mono Float32 PCM samples to a 16-bit RIFF WAV Blob. */
export function encodeMonoPcm16Wav(samples: Float32Array, sampleRate: number): Blob {
  const sr = Math.max(8000, Math.round(sampleRate));
  const length = samples.length * 2 + 44;
  const buffer = new ArrayBuffer(length);
  const view = new DataView(buffer);
  writeWavHeader(view, 1, sr, samples.length);
  let pos = 44;
  for (let i = 0; i < samples.length; i++, pos += 2) {
    const s = Math.max(-1, Math.min(1, Number.isFinite(samples[i]) ? samples[i] : 0));
    view.setInt16(pos, s < 0 ? Math.round(s * 32768) : Math.round(s * 32767), true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

/** Encode stereo Float32 PCM channels to a 16-bit RIFF WAV Blob. */
export function encodeStereoPcm16Wav(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number
): Blob {
  const sr = Math.max(8000, Math.round(sampleRate));
  const frames = Math.min(left.length, right.length);
  const length = frames * 4 + 44;
  const buffer = new ArrayBuffer(length);
  const view = new DataView(buffer);
  writeWavHeader(view, 2, sr, frames);
  let pos = 44;
  for (let i = 0; i < frames; i++, pos += 4) {
    const l = Math.max(-1, Math.min(1, Number.isFinite(left[i]) ? left[i] : 0));
    const r = Math.max(-1, Math.min(1, Number.isFinite(right[i]) ? right[i] : 0));
    view.setInt16(pos, l < 0 ? Math.round(l * 32768) : Math.round(l * 32767), true);
    view.setInt16(pos + 2, r < 0 ? Math.round(r * 32768) : Math.round(r * 32767), true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

function writeWavHeader(
  view: DataView,
  channels: number,
  sampleRate: number,
  frames: number
): void {
  const byteRate = sampleRate * channels * 2;
  const dataSize = frames * channels * 2;
  view.setUint32(0, 0x46464952, true); // "RIFF"
  view.setUint32(4, 36 + dataSize, true);
  view.setUint32(8, 0x45564157, true); // "WAVE"
  view.setUint32(12, 0x20746d66, true); // "fmt "
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(36, 0x61746164, true); // "data"
  view.setUint32(40, dataSize, true);
}

import type { FrameRecord } from '../sim/types';

export function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0]!;
  const pos = (sorted.length - 1) * Math.max(0, Math.min(1, q));
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const frac = pos - lo;
  return sorted[lo]! * (1 - frac) + sorted[hi]! * frac;
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return quantile(sorted, 0.5);
}

/**
 * 計算加權掉幀密度 J（包含嚴重度指數 1.35 與連續掉幀加重係數）。
 */
export function computeJankDensity(frames: readonly FrameRecord[]): {
  jankDensity: number;
  dropRate: number;
  maxStreak: number;
} {
  if (frames.length === 0) {
    return { jankDensity: 0, dropRate: 0, maxStreak: 0 };
  }
  let weightedSum = 0;
  let droppedFrameCount = 0;
  let maxStreak = 0;

  for (let i = 0; i < frames.length; i += 1) {
    const f = frames[i]!;
    if (f.streak > maxStreak) maxStreak = f.streak;
    if (f.droppedFrames > 0) {
      droppedFrameCount += 1;
      const streakMultiplier = 1 + 0.35 * Math.min(f.streak - 1, 4);
      weightedSum += Math.pow(f.droppedFrames, 1.35) * streakMultiplier;
    }
  }

  return {
    jankDensity: weightedSum / frames.length,
    dropRate: droppedFrameCount / frames.length,
    maxStreak,
  };
}

/**
 * 計算相鄰幀耗時差值的中位絕對偏差 MAD(Δft)，衡量未掉幀時的節奏抖動。
 */
export function computeFramePacingMadMs(frames: readonly FrameRecord[]): {
  pacingMadMs: number;
  pairCount: number;
} {
  if (frames.length < 2) {
    return { pacingMadMs: 0, pairCount: 0 };
  }
  const deltas: number[] = [];
  for (let i = 1; i < frames.length; i += 1) {
    deltas.push(Math.abs(frames[i]!.frameTimeMs - frames[i - 1]!.frameTimeMs));
  }
  const med = median(deltas);
  const absDevs = deltas.map((d) => Math.abs(d - med));
  // 結合中位跳動量與其 MAD，避免「每幀穩定劇烈跳動 (交替 4/8ms)」得到 0 誤差
  return {
    pacingMadMs: med * 0.65 + median(absDevs) * 0.35,
    pairCount: deltas.length,
  };
}

import { SeededPrng } from '../sim/prng';
import {
  VSYNC_PERIOD_MS,
  type ScheduledTaskTemplate,
  type SuiteType,
  type WorkloadPerturbation,
  type WorkloadPlan,
  type WorkloadTier,
} from '../sim/types';
import { deriveOfficialPerturbation, getWorkloadTierMeta } from './suites';

export interface GenerateWorkloadOptions {
  tier: WorkloadTier;
  seed: string;
  durationMs?: number;
  suiteType?: SuiteType;
  perturbation?: WorkloadPerturbation;
}

/**
 * 確定性四級負載產生器（嚴格純 CPU 任務，無 GPU/NPU/DRAM 模型）。
 * - 120fps 幀到達時間精確對齊 k * (1000 / 120) ms，確保亞毫秒掉幀邊界判定可靠。
 * - 當 suiteType === 'official_hidden' 時，自動套用確定性負載參數微擾
 *   （突發間隔 ±10%、運算量 ±8%、背景執行緒 ±1、初始室溫 23..27°C）防止過擬合。
 */
export function generateWorkload(opts: GenerateWorkloadOptions): WorkloadPlan {
  const meta = getWorkloadTierMeta(opts.tier);
  const durationMs = opts.durationMs ?? meta.defaultDurationMs;
  const suiteType: SuiteType = opts.suiteType ?? 'dev';
  const perturbation =
    opts.perturbation ??
    (suiteType === 'official_hidden' ? deriveOfficialPerturbation(opts.seed) : undefined);

  const prng = new SeededPrng(`workload:${suiteType}:${opts.tier}:${opts.seed}`);
  const jitterWork = (val: number): number => {
    if (!perturbation) return val;
    return val * prng.nextRange(1 - perturbation.workJitterPct, 1 + perturbation.workJitterPct);
  };
  const jitterGap = (val: number): number => {
    if (!perturbation) return val;
    return val * prng.nextRange(1 - perturbation.arrivalJitterPct, 1 + perturbation.arrivalJitterPct);
  };
  const bgDelta = perturbation?.bgLaneDelta ?? 0;

  const tasks: ScheduledTaskTemplate[] = [];
  let frameId = 1;

  const pushFramePair = (arrivalMs: number, uiWork: number, renderWork: number): void => {
    const key = `f-${frameId}`;
    const deadlineMs = arrivalMs + VSYNC_PERIOD_MS;
    tasks.push({
      kind: 'ui_frame',
      priority: 2,
      arrivalMs,
      deadlineMs,
      workUnits: jitterWork(uiWork),
      isFrameCritical: true,
      frameId,
      frameArrivalMs: arrivalMs,
      pairKey: key,
    });
    tasks.push({
      kind: 'render_frame',
      priority: 1,
      arrivalMs,
      deadlineMs,
      workUnits: jitterWork(renderWork),
      isFrameCritical: true,
      frameId,
      frameArrivalMs: arrivalMs,
      dependsOnPairKey: key,
    });
    frameId += 1;
  };

  if (opts.tier === 'light') {
    let burstStartMs = jitterGap(prng.nextRange(400, 900));
    while (burstStartMs < durationMs - 200) {
      const frameCount = prng.nextInt(18, 45);
      const startSlot = Math.ceil(burstStartMs / VSYNC_PERIOD_MS);
      for (let i = 0; i < frameCount; i += 1) {
        const t = (startSlot + i) * VSYNC_PERIOD_MS;
        if (t >= durationMs - 1) break;
        pushFramePair(t, prng.nextRange(1.4, 2.9), prng.nextRange(1.6, 3.2));
      }
      burstStartMs =
        (startSlot + frameCount) * VSYNC_PERIOD_MS + jitterGap(prng.nextRange(1200, 2400));
    }

    let tBurst = jitterGap(prng.nextRange(600, 1200));
    while (tBurst < durationMs - 100) {
      tasks.push({
        kind: 'interactive_burst',
        priority: 18,
        arrivalMs: tBurst,
        deadlineMs: null,
        workUnits: jitterWork(prng.nextRange(6, 14)),
        isFrameCritical: false,
        frameId: null,
        frameArrivalMs: null,
      });
      tBurst += jitterGap(prng.nextRange(1500, 2800));
    }

    let tBg = jitterGap(250);
    while (tBg < durationMs - 200) {
      tasks.push({
        kind: 'bg_compute',
        priority: 75,
        arrivalMs: tBg,
        deadlineMs: null,
        workUnits: jitterWork(prng.nextRange(18, 34)),
        isFrameCritical: false,
        frameId: null,
        frameArrivalMs: null,
      });
      tBg += jitterGap(prng.nextRange(1400, 2200));
    }
  } else if (opts.tier === 'medium') {
    const totalSlots = Math.floor(durationMs / VSYNC_PERIOD_MS);
    for (let k = 0; k < totalSlots; k += 1) {
      const t = k * VSYNC_PERIOD_MS;
      const spike = k % 47 === 0 ? prng.nextRange(1.8, 3.2) : 0;
      pushFramePair(t, prng.nextRange(2.4, 4.4) + spike * 0.55, prng.nextRange(2.6, 4.8) + spike * 0.45);
    }

    let tBurst = jitterGap(prng.nextRange(300, 700));
    while (tBurst < durationMs - 100) {
      tasks.push({
        kind: 'interactive_burst',
        priority: 16,
        arrivalMs: tBurst,
        deadlineMs: null,
        workUnits: jitterWork(prng.nextRange(10, 24)),
        isFrameCritical: false,
        frameId: null,
        frameArrivalMs: null,
      });
      tBurst += jitterGap(prng.nextRange(850, 1500));
    }

    for (let lane = 0; lane < 3; lane += 1) {
      let tIo = jitterGap(100 + lane * 260);
      while (tIo < durationMs - 300) {
        tasks.push({
          kind: 'io_worker',
          priority: 42 + lane * 3,
          arrivalMs: tIo,
          deadlineMs: null,
          workUnits: jitterWork(prng.nextRange(40, 85)),
          isFrameCritical: false,
          frameId: null,
          frameArrivalMs: null,
          ioEvents: [
            { triggerRatio: 0.28, durationMs: prng.nextRange(6, 16) },
            { triggerRatio: 0.66, durationMs: prng.nextRange(8, 22) },
          ],
        });
        tIo += jitterGap(prng.nextRange(420, 780));
      }
    }

    let tBg = jitterGap(200);
    while (tBg < durationMs - 300) {
      tasks.push({
        kind: 'bg_compute',
        priority: 72,
        arrivalMs: tBg,
        deadlineMs: null,
        workUnits: jitterWork(prng.nextRange(120, 240)),
        isFrameCritical: false,
        frameId: null,
        frameArrivalMs: null,
      });
      tBg += jitterGap(prng.nextRange(900, 1500));
    }
  } else if (opts.tier === 'heavy') {
    const wavePeriod = Math.round(jitterGap(4200));
    const waveDuty = Math.round(jitterGap(1600));
    const totalSlots = Math.floor(durationMs / VSYNC_PERIOD_MS);
    for (let k = 0; k < totalSlots; k += 1) {
      const t = k * VSYNC_PERIOD_MS;
      const inWave = t % Math.max(2500, wavePeriod) < waveDuty;
      const spike = inWave
        ? prng.nextRange(2.4, 4.4)
        : k % 29 === 0
          ? prng.nextRange(2.8, 4.6)
          : 0;
      pushFramePair(
        t,
        prng.nextRange(5.4, 8.2) + spike * 0.55,
        prng.nextRange(4.8, 7.8) + spike * 0.45,
      );
    }

    let tBurst = jitterGap(prng.nextRange(160, 400));
    while (tBurst < durationMs - 80) {
      tasks.push({
        kind: 'interactive_burst',
        priority: 15,
        arrivalMs: tBurst,
        deadlineMs: null,
        workUnits: jitterWork(prng.nextRange(16, 34)),
        isFrameCritical: false,
        frameId: null,
        frameArrivalMs: null,
      });
      tBurst += jitterGap(prng.nextRange(460, 880));
    }

    for (let lane = 0; lane < 3; lane += 1) {
      let tIo = jitterGap(50 + lane * 140);
      while (tIo < durationMs - 200) {
        tasks.push({
          kind: 'io_worker',
          priority: 40,
          arrivalMs: tIo,
          deadlineMs: null,
          workUnits: jitterWork(prng.nextRange(160, 290)),
          isFrameCritical: false,
          frameId: null,
          frameArrivalMs: null,
          ioEvents: [
            { triggerRatio: 0.35, durationMs: prng.nextRange(4, 9) },
            { triggerRatio: 0.72, durationMs: prng.nextRange(4, 9) },
          ],
        });
        tIo += jitterGap(prng.nextRange(210, 360));
      }
    }

    const waveLanes = Math.max(4, 6 + bgDelta);
    for (let waveStart = 300; waveStart < durationMs - 300; waveStart += Math.max(2500, wavePeriod)) {
      for (let lane = 0; lane < waveLanes; lane += 1) {
        tasks.push({
          kind: 'bg_compute',
          priority: 66 + (lane % 4),
          arrivalMs: waveStart + lane * 18,
          deadlineMs: null,
          workUnits: jitterWork(prng.nextRange(2600, 3900)),
          isFrameCritical: false,
          frameId: null,
          frameArrivalMs: null,
        });
      }
    }
    const baseLanes = Math.max(3, 4 + bgDelta);
    for (let lane = 0; lane < baseLanes; lane += 1) {
      let tBg = lane * 70;
      while (tBg < durationMs - 100) {
        tasks.push({
          kind: 'bg_compute',
          priority: 72 + lane,
          arrivalMs: tBg,
          deadlineMs: null,
          workUnits: jitterWork(prng.nextRange(1300, 2100)),
          isFrameCritical: false,
          frameId: null,
          frameArrivalMs: null,
        });
        tBg += jitterGap(prng.nextRange(1200, 1650));
      }
    }
  } else {
    const wavePeriod = Math.round(jitterGap(3800));
    const waveDuty = Math.round(jitterGap(1500));
    const totalSlots = Math.floor(durationMs / VSYNC_PERIOD_MS);
    for (let k = 0; k < totalSlots; k += 1) {
      const t = k * VSYNC_PERIOD_MS;
      const inWave = t % Math.max(2400, wavePeriod) < waveDuty;
      const spike = inWave
        ? prng.nextRange(3.2, 5.6)
        : k % 21 === 0
          ? prng.nextRange(3.5, 5.8)
          : 0;
      pushFramePair(
        t,
        prng.nextRange(5.8, 8.8) + spike * 0.5,
        prng.nextRange(5.2, 8.2) + spike * 0.5,
      );
    }

    let tBurst = jitterGap(prng.nextRange(110, 290));
    while (tBurst < durationMs - 80) {
      tasks.push({
        kind: 'interactive_burst',
        priority: 14,
        arrivalMs: tBurst,
        deadlineMs: null,
        workUnits: jitterWork(prng.nextRange(20, 42)),
        isFrameCritical: false,
        frameId: null,
        frameArrivalMs: null,
      });
      tBurst += jitterGap(prng.nextRange(380, 720));
    }

    const bgLanes = Math.max(8, 10 + bgDelta);
    for (let lane = 0; lane < bgLanes; lane += 1) {
      let tWave = lane * 8;
      while (tWave < durationMs - 100) {
        tasks.push({
          kind: 'bg_compute',
          priority: 70 + (lane % 5),
          arrivalMs: tWave,
          deadlineMs: null,
          workUnits: jitterWork(prng.nextRange(4200, 6200)),
          isFrameCritical: false,
          frameId: null,
          frameArrivalMs: null,
        });
        tWave += Math.max(2400, wavePeriod);
      }
    }
  }

  return {
    tier: opts.tier,
    seed: opts.seed,
    durationMs,
    description: meta.description,
    tasks,
    tEnvC: perturbation?.tEnvC,
    suiteType,
    perturbation,
  };
}

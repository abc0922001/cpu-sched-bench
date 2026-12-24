import { SeededPrng } from '../sim/prng';
import {
  VSYNC_PERIOD_MS,
  type ScheduledTaskTemplate,
  type WorkloadPlan,
  type WorkloadTier,
} from '../sim/types';
import { getWorkloadTierMeta } from './suites';

export interface GenerateWorkloadOptions {
  tier: WorkloadTier;
  seed: string;
  durationMs?: number;
}

/**
 * 確定性四級負載產生器（嚴格純 CPU 任務，無 GPU/NPU/DRAM 模型）。
 * 120fps 幀到達時間精確對齊 k * (1000 / 120) ms，確保亞毫秒掉幀邊界判定可靠。
 */
export function generateWorkload(opts: GenerateWorkloadOptions): WorkloadPlan {
  const meta = getWorkloadTierMeta(opts.tier);
  const durationMs = opts.durationMs ?? meta.defaultDurationMs;
  const prng = new SeededPrng(`workload:${opts.tier}:${opts.seed}`);
  const tasks: ScheduledTaskTemplate[] = [];
  let frameId = 1;

  const pushFramePair = (
    arrivalMs: number,
    uiWork: number,
    renderWork: number,
  ): void => {
    const key = `f-${frameId}`;
    const deadlineMs = arrivalMs + VSYNC_PERIOD_MS;
    tasks.push({
      kind: 'ui_frame',
      priority: 2,
      arrivalMs,
      deadlineMs,
      workUnits: uiWork,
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
      workUnits: renderWork,
      isFrameCritical: true,
      frameId,
      frameArrivalMs: arrivalMs,
      dependsOnPairKey: key,
    });
    frameId += 1;
  };

  if (opts.tier === 'light') {
    // 輕負載：間歇性觸控滑動 120fps 短窗口 + 小量互動與背景同步
    let burstStartMs = prng.nextRange(400, 900);
    while (burstStartMs < durationMs - 200) {
      const frameCount = prng.nextInt(18, 45);
      const startSlot = Math.ceil(burstStartMs / VSYNC_PERIOD_MS);
      for (let i = 0; i < frameCount; i += 1) {
        const t = (startSlot + i) * VSYNC_PERIOD_MS;
        if (t >= durationMs - 1) break;
        const ui = prng.nextRange(1.4, 2.9);
        const render = prng.nextRange(1.6, 3.2);
        pushFramePair(t, ui, render);
      }
      burstStartMs = (startSlot + frameCount) * VSYNC_PERIOD_MS + prng.nextRange(1200, 2400);
    }

    // 稀疏非幀互動突發
    let tBurst = prng.nextRange(600, 1200);
    while (tBurst < durationMs - 100) {
      tasks.push({
        kind: 'interactive_burst',
        priority: 18,
        arrivalMs: tBurst,
        deadlineMs: null,
        workUnits: prng.nextRange(6, 14),
        isFrameCritical: false,
        frameId: null,
        frameArrivalMs: null,
      });
      tBurst += prng.nextRange(1500, 2800);
    }

    // 輕量週期背景同步
    let tBg = 250;
    while (tBg < durationMs - 200) {
      tasks.push({
        kind: 'bg_compute',
        priority: 75,
        arrivalMs: tBg,
        deadlineMs: null,
        workUnits: prng.nextRange(18, 34),
        isFrameCritical: false,
        frameId: null,
        frameArrivalMs: null,
      });
      tBg += prng.nextRange(1400, 2200);
    }
  } else if (opts.tier === 'medium') {
    // 中負載：持續 120fps 滑動（UI → RenderThread）+ 2~4 條 I/O 交錯任務 + 互動事件
    const totalSlots = Math.floor(durationMs / VSYNC_PERIOD_MS);
    for (let k = 0; k < totalSlots; k += 1) {
      const t = k * VSYNC_PERIOD_MS;
      // 偶有微幅列表複雜項目波動
      const spike = k % 47 === 0 ? prng.nextRange(1.8, 3.2) : 0;
      const ui = prng.nextRange(2.4, 4.4) + spike * 0.55;
      const render = prng.nextRange(2.6, 4.8) + spike * 0.45;
      pushFramePair(t, ui, render);
    }

    // 互動事件
    let tBurst = prng.nextRange(300, 700);
    while (tBurst < durationMs - 100) {
      tasks.push({
        kind: 'interactive_burst',
        priority: 16,
        arrivalMs: tBurst,
        deadlineMs: null,
        workUnits: prng.nextRange(10, 24),
        isFrameCritical: false,
        frameId: null,
        frameArrivalMs: null,
      });
      tBurst += prng.nextRange(850, 1500);
    }

    // I/O 阻塞交錯執行緒（週期到達，含多段 I/O 暫停）
    for (let lane = 0; lane < 3; lane += 1) {
      let tIo = 100 + lane * 260;
      while (tIo < durationMs - 300) {
        tasks.push({
          kind: 'io_worker',
          priority: 42 + lane * 3,
          arrivalMs: tIo,
          deadlineMs: null,
          workUnits: prng.nextRange(40, 85),
          isFrameCritical: false,
          frameId: null,
          frameArrivalMs: null,
          ioEvents: [
            { triggerRatio: 0.28, durationMs: prng.nextRange(6, 16) },
            { triggerRatio: 0.66, durationMs: prng.nextRange(8, 22) },
          ],
        });
        tIo += prng.nextRange(420, 780);
      }
    }

    // 背景工作
    let tBg = 200;
    while (tBg < durationMs - 300) {
      tasks.push({
        kind: 'bg_compute',
        priority: 72,
        arrivalMs: tBg,
        deadlineMs: null,
        workUnits: prng.nextRange(120, 240),
        isFrameCritical: false,
        frameId: null,
        frameArrivalMs: null,
      });
      tBg += prng.nextRange(900, 1500);
    }
  } else if (opts.tier === 'heavy') {
    // 重負載：高運算量連續 120fps 渲染準備 + 週期性脈衝尖峰 (burst wave) 考驗降頻穩定度
    const totalSlots = Math.floor(durationMs / VSYNC_PERIOD_MS);
    for (let k = 0; k < totalSlots; k += 1) {
      const t = k * VSYNC_PERIOD_MS;
      const inWave = (t % 4200) < 1600;
      const spike = inWave
        ? prng.nextRange(2.4, 4.4)
        : k % 29 === 0
          ? prng.nextRange(2.8, 4.6)
          : 0;
      const ui = prng.nextRange(5.4, 8.2) + spike * 0.55;
      const render = prng.nextRange(4.8, 7.8) + spike * 0.45;
      pushFramePair(t, ui, render);
    }

    // 頻繁互動事件
    let tBurst = prng.nextRange(160, 400);
    while (tBurst < durationMs - 80) {
      tasks.push({
        kind: 'interactive_burst',
        priority: 15,
        arrivalMs: tBurst,
        deadlineMs: null,
        workUnits: prng.nextRange(16, 34),
        isFrameCritical: false,
        frameId: null,
        frameArrivalMs: null,
      });
      tBurst += prng.nextRange(460, 880);
    }

    // I/O 資源串流解壓執行緒
    for (let lane = 0; lane < 3; lane += 1) {
      let tIo = 50 + lane * 140;
      while (tIo < durationMs - 200) {
        tasks.push({
          kind: 'io_worker',
          priority: 40,
          arrivalMs: tIo,
          deadlineMs: null,
          workUnits: prng.nextRange(160, 290),
          isFrameCritical: false,
          frameId: null,
          frameArrivalMs: null,
          ioEvents: [
            { triggerRatio: 0.35, durationMs: prng.nextRange(4, 9) },
            { triggerRatio: 0.72, durationMs: prng.nextRange(4, 9) },
          ],
        });
        tIo += prng.nextRange(210, 360);
      }
    }

    // 週期性背景脈衝波（每 4.2s 一波 1.6s 高併發突波，迫使溫控進入進出切換）
    for (let waveStart = 300; waveStart < durationMs - 300; waveStart += 4200) {
      for (let lane = 0; lane < 6; lane += 1) {
        tasks.push({
          kind: 'bg_compute',
          priority: 66 + (lane % 4),
          arrivalMs: waveStart + lane * 18,
          deadlineMs: null,
          workUnits: prng.nextRange(2600, 3900),
          isFrameCritical: false,
          frameId: null,
          frameArrivalMs: null,
        });
      }
    }
    // 基礎持續輔助計算
    for (let lane = 0; lane < 4; lane += 1) {
      let tBg = lane * 70;
      while (tBg < durationMs - 100) {
        tasks.push({
          kind: 'bg_compute',
          priority: 72 + lane,
          arrivalMs: tBg,
          deadlineMs: null,
          workUnits: prng.nextRange(1300, 2100),
          isFrameCritical: false,
          frameId: null,
          frameArrivalMs: null,
        });
        tBg += prng.nextRange(1200, 1650);
      }
    }
  } else {
    // 極限負載：全核滿載背景壓測 + 週期性脈衝尖峰激烈搶核 + 前景 120fps 死線保護
    const totalSlots = Math.floor(durationMs / VSYNC_PERIOD_MS);
    for (let k = 0; k < totalSlots; k += 1) {
      const t = k * VSYNC_PERIOD_MS;
      const inWave = (t % 3800) < 1500;
      const spike = inWave
        ? prng.nextRange(3.2, 5.6)
        : k % 21 === 0
          ? prng.nextRange(3.5, 5.8)
          : 0;
      const ui = prng.nextRange(5.8, 8.8) + spike * 0.5;
      const render = prng.nextRange(5.2, 8.2) + spike * 0.5;
      pushFramePair(t, ui, render);
    }

    // 互動突發
    let tBurst = prng.nextRange(110, 290);
    while (tBurst < durationMs - 80) {
      tasks.push({
        kind: 'interactive_burst',
        priority: 14,
        arrivalMs: tBurst,
        deadlineMs: null,
        workUnits: prng.nextRange(20, 42),
        isFrameCritical: false,
        frameId: null,
        frameArrivalMs: null,
      });
      tBurst += prng.nextRange(380, 720);
    }

    // 10 條持續滿載背景壓測執行緒 + 脈衝波（每 3.8s 交替滿壓與短喘息以測試熱震盪）
    for (let lane = 0; lane < 10; lane += 1) {
      let tWave = lane * 8;
      while (tWave < durationMs - 100) {
        const work = prng.nextRange(4200, 6200);
        tasks.push({
          kind: 'bg_compute',
          priority: 70 + (lane % 5),
          arrivalMs: tWave,
          deadlineMs: null,
          workUnits: work,
          isFrameCritical: false,
          frameId: null,
          frameArrivalMs: null,
        });
        tWave += 3800;
      }
    }
  }

  return {
    tier: opts.tier,
    seed: opts.seed,
    durationMs,
    description: meta.description,
    tasks,
  };
}

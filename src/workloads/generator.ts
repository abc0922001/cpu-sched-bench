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
    // 重負載：高運算量連續 120fps 渲染準備 + 持續輔助計算積熱
    const totalSlots = Math.floor(durationMs / VSYNC_PERIOD_MS);
    for (let k = 0; k < totalSlots; k += 1) {
      const t = k * VSYNC_PERIOD_MS;
      const spike = k % 31 === 0 ? prng.nextRange(3.2, 5.2) : 0;
      const ui = prng.nextRange(4.8, 7.6) + spike * 0.55;
      const render = prng.nextRange(4.4, 7.2) + spike * 0.45;
      pushFramePair(t, ui, render);
    }

    // 頻繁互動事件
    let tBurst = prng.nextRange(180, 450);
    while (tBurst < durationMs - 80) {
      tasks.push({
        kind: 'interactive_burst',
        priority: 15,
        arrivalMs: tBurst,
        deadlineMs: null,
        workUnits: prng.nextRange(14, 30),
        isFrameCritical: false,
        frameId: null,
        frameArrivalMs: null,
      });
      tBurst += prng.nextRange(520, 960);
    }

    // I/O 資源串流解壓執行緒
    for (let lane = 0; lane < 2; lane += 1) {
      let tIo = 50 + lane * 180;
      while (tIo < durationMs - 200) {
        tasks.push({
          kind: 'io_worker',
          priority: 40,
          arrivalMs: tIo,
          deadlineMs: null,
          workUnits: prng.nextRange(140, 260),
          isFrameCritical: false,
          frameId: null,
          frameArrivalMs: null,
          ioEvents: [
            { triggerRatio: 0.35, durationMs: prng.nextRange(4, 10) },
            { triggerRatio: 0.72, durationMs: prng.nextRange(4, 10) },
          ],
        });
        tIo += prng.nextRange(240, 420);
      }
    }

    // 持續中高度背景輔助計算（促成 30 秒內真實熱累積）
    for (let lane = 0; lane < 4; lane += 1) {
      let tBg = lane * 80;
      while (tBg < durationMs - 100) {
        const work = prng.nextRange(1400, 2400);
        tasks.push({
          kind: 'bg_compute',
          priority: 68 + lane,
          arrivalMs: tBg,
          deadlineMs: null,
          workUnits: work,
          isFrameCritical: false,
          frameId: null,
          frameArrivalMs: null,
        });
        tBg += prng.nextRange(1100, 1500);
      }
    }
  } else {
    // 極限負載：全核滿載背景壓測激烈搶核 + 前景 120fps 死線保護
    const totalSlots = Math.floor(durationMs / VSYNC_PERIOD_MS);
    for (let k = 0; k < totalSlots; k += 1) {
      const t = k * VSYNC_PERIOD_MS;
      const spike = k % 23 === 0 ? prng.nextRange(3.5, 6.0) : 0;
      const ui = prng.nextRange(5.2, 8.2) + spike * 0.5;
      const render = prng.nextRange(4.8, 7.8) + spike * 0.5;
      pushFramePair(t, ui, render);
    }

    // 互動突發
    let tBurst = prng.nextRange(120, 320);
    while (tBurst < durationMs - 80) {
      tasks.push({
        kind: 'interactive_burst',
        priority: 14,
        arrivalMs: tBurst,
        deadlineMs: null,
        workUnits: prng.nextRange(18, 38),
        isFrameCritical: false,
        frameId: null,
        frameArrivalMs: null,
      });
      tBurst += prng.nextRange(420, 780);
    }

    // 10 條持續滿載背景壓測執行緒（覆蓋 8 核並造成真實競爭排隊）
    for (let lane = 0; lane < 10; lane += 1) {
      const work = prng.nextRange(60000, 95000);
      tasks.push({
        kind: 'bg_compute',
        priority: 70 + (lane % 5),
        arrivalMs: lane * 5,
        deadlineMs: null,
        workUnits: work,
        isFrameCritical: false,
        frameId: null,
        frameArrivalMs: null,
      });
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

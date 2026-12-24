/// <reference lib="webworker" />
import { getSchedulerById } from '../schedulers/index';
import { scoreSimulation } from '../scoring/formula';
import { SimulationEngine } from '../sim/engine';
import {
  SIM_VERSION,
  type BenchmarkRunSummary,
  type ObservationMode,
  type RawSimMetrics,
  type ScoreBreakdown,
  type SimTickTelemetry,
  type WorkloadTier,
} from '../sim/types';
import { getSoCById } from '../socs/registry';
import { generateWorkload } from '../workloads/generator';
import { WORKLOAD_TIERS } from '../workloads/suites';

export interface SimStartMessage {
  type: 'START';
  socId: string;
  schedulerId: string;
  workloadTier: WorkloadTier;
  seed: string;
  observationMode: ObservationMode;
  coolingStrength: number;
  speed: number;
  durationMs?: number;
}

export type WorkerInboundMessage =
  | SimStartMessage
  | { type: 'PAUSE' }
  | { type: 'RESUME' }
  | { type: 'STOP' }
  | { type: 'SET_SPEED'; speed: number }
  | { type: 'SET_COOLING'; coolingStrength: number }
  | {
      type: 'RUN_BENCHMARK_SUITE';
      socId: string;
      schedulerId: string;
      seed: string;
      observationMode: ObservationMode;
      coolingStrength: number;
    };

export type WorkerOutboundMessage =
  | {
      type: 'BATCH';
      telemetry: SimTickTelemetry;
      frameWindow: SimTickTelemetry['newFrames'];
      progress: number;
      elapsedMs: number;
      durationMs: number;
    }
  | {
      type: 'DONE';
      metrics: RawSimMetrics;
      score: ScoreBreakdown;
      summary: BenchmarkRunSummary;
    }
  | {
      type: 'SUITE_RESULT';
      summaries: BenchmarkRunSummary[];
    }
  | {
      type: 'STATE';
      running: boolean;
      coolingStrength: number;
      isOfficialEligible: boolean;
    };

let engine: SimulationEngine | null = null;
let timerId: number | null = null;
let running = false;
let speed = 1; // 1 = ~16 ticks per 16ms frame (1x 模擬速度，以實時 1ms=1ms 縮放)
let activeConfig: SimStartMessage | null = null;

function clearLoop(): void {
  if (timerId !== null) {
    self.clearInterval(timerId);
    timerId = null;
  }
}

function postState(): void {
  const msg: WorkerOutboundMessage = {
    type: 'STATE',
    running,
    coolingStrength: engine ? engine.coolingStrength : (activeConfig?.coolingStrength ?? 50),
    isOfficialEligible: engine ? engine.officialEligible : true,
  };
  self.postMessage(msg);
}

function runTickBatch(): void {
  if (!engine || !running || !activeConfig) return;

  // 每 33ms 推送一次 UI 批次（~30Hz 遙測節流，主執行緒以 rAF 繪製保持低 INP）
  const batchIntervalMs = 33;
  const ticksPerBatch = Math.max(1, Math.round(batchIntervalMs * speed));
  const frameWindow: SimTickTelemetry['newFrames'] = [];
  let lastTelemetry: SimTickTelemetry | null = null;

  for (let i = 0; i < ticksPerBatch; i += 1) {
    if (engine.isFinished) break;
    const t = engine.step();
    lastTelemetry = t;
    for (let f = 0; f < t.newFrames.length; f += 1) {
      frameWindow.push(t.newFrames[f]!);
    }
  }

  if (lastTelemetry) {
    const durationMs = engine.workload.durationMs;
    const batchMsg: WorkerOutboundMessage = {
      type: 'BATCH',
      telemetry: lastTelemetry,
      frameWindow,
      progress: Math.min(1, engine.currentTimeMs / Math.max(1, durationMs)),
      elapsedMs: engine.currentTimeMs,
      durationMs,
    };
    self.postMessage(batchMsg);
  }

  if (engine.isFinished) {
    running = false;
    clearLoop();
    const metrics = engine.getMetrics();
    const score = scoreSimulation(metrics, engine.soc, activeConfig.workloadTier);
    const summary: BenchmarkRunSummary = {
      socId: engine.soc.id,
      socName: engine.soc.name,
      schedulerId: engine.scheduler.id,
      schedulerName: engine.scheduler.name,
      workloadTier: activeConfig.workloadTier,
      seed: activeConfig.seed,
      observationMode: activeConfig.observationMode,
      coolingStrength: metrics.coolingStrengthFinal,
      simVersion: SIM_VERSION,
      metrics,
      score,
    };
    const doneMsg: WorkerOutboundMessage = {
      type: 'DONE',
      metrics,
      score,
      summary,
    };
    self.postMessage(doneMsg);
    postState();
  }
}

function startLoop(): void {
  clearLoop();
  running = true;
  timerId = self.setInterval(runTickBatch, 33);
  postState();
}

self.onmessage = (event: MessageEvent<WorkerInboundMessage>) => {
  const msg = event.data;
  switch (msg.type) {
    case 'START': {
      clearLoop();
      const soc = getSoCById(msg.socId);
      const scheduler = getSchedulerById(msg.schedulerId);
      const workload = generateWorkload({
        tier: msg.workloadTier,
        seed: msg.seed,
        durationMs: msg.durationMs,
      });
      activeConfig = msg;
      speed = Math.max(0.25, msg.speed);
      engine = new SimulationEngine({
        soc,
        scheduler,
        workload,
        observationMode: msg.observationMode,
        coolingStrength: msg.coolingStrength,
      });
      // 先跑 1 tick 讓畫面立即呈現有效狀態
      runTickBatch();
      startLoop();
      break;
    }
    case 'PAUSE': {
      running = false;
      clearLoop();
      postState();
      break;
    }
    case 'RESUME': {
      if (engine && !engine.isFinished) {
        startLoop();
      }
      break;
    }
    case 'STOP': {
      running = false;
      clearLoop();
      engine = null;
      postState();
      break;
    }
    case 'SET_SPEED': {
      speed = Math.max(0.25, msg.speed);
      break;
    }
    case 'SET_COOLING': {
      // 嚴格不重置模擬時間、任務或溫度狀態；觸及 0%/100% 即永久鎖定非正式資格
      if (engine) {
        engine.setCoolingStrength(msg.coolingStrength);
        postState();
      }
      break;
    }
    case 'RUN_BENCHMARK_SUITE': {
      const soc = getSoCById(msg.socId);
      const scheduler = getSchedulerById(msg.schedulerId);
      const summaries: BenchmarkRunSummary[] = [];

      for (const tierMeta of WORKLOAD_TIERS) {
        const workload = generateWorkload({
          tier: tierMeta.id,
          seed: msg.seed,
        });
        const benchEngine = new SimulationEngine({
          soc,
          scheduler,
          workload,
          observationMode: msg.observationMode,
          coolingStrength: msg.coolingStrength,
        });
        const metrics = benchEngine.runToCompletion();
        const score = scoreSimulation(metrics, soc, tierMeta.id);
        summaries.push({
          socId: soc.id,
          socName: soc.name,
          schedulerId: scheduler.id,
          schedulerName: scheduler.name,
          workloadTier: tierMeta.id,
          seed: msg.seed,
          observationMode: msg.observationMode,
          coolingStrength: msg.coolingStrength,
          simVersion: SIM_VERSION,
          metrics,
          score,
        });
      }

      const out: WorkerOutboundMessage = {
        type: 'SUITE_RESULT',
        summaries,
      };
      self.postMessage(out);
      break;
    }
  }
};

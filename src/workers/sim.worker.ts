/// <reference lib="webworker" />
import { ALL_SCHEDULERS, getSchedulerById } from '../schedulers/index';
import { buildCrossSoCComparison, type CrossSoCScoreComparison } from '../scoring/comparator';
import { computeCrossScenarioAggregate, scoreSimulation } from '../scoring/formula';
import { SimulationEngine } from '../sim/engine';
import {
  SIM_VERSION,
  type BenchmarkRunSummary,
  type ObservationMode,
  type RawSimMetrics,
  type ScoreBreakdown,
  type SimTickTelemetry,
  type SuiteType,
  type WorkloadTier,
} from '../sim/types';
import { ALL_SOCS, getSoCById } from '../socs/registry';
import { generateWorkload } from '../workloads/generator';
import { getSeedPoolForSuite, WORKLOAD_TIERS } from '../workloads/suites';

export interface SimStartMessage {
  type: 'START';
  socId: string;
  schedulerId: string;
  workloadTier: WorkloadTier;
  seed: string;
  suiteType?: SuiteType;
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
      suiteType?: SuiteType;
      observationMode: ObservationMode;
      coolingStrength: number;
    }
  | {
      type: 'RUN_AB_SUITE';
      socId: string;
      schedulerAId: string;
      schedulerBId: string;
      seed: string;
      suiteType?: SuiteType;
      observationMode: ObservationMode;
      coolingStrength: number;
    }
  | {
      type: 'RUN_PARETO_MATRIX';
      socId: string;
      seed: string;
      suiteType?: SuiteType;
      observationMode: ObservationMode;
      coolingStrength: number;
    }
  | {
      type: 'RUN_CROSS_SOC_COMPARATOR';
      schedulerId: string;
      seed: string;
      suiteType?: SuiteType;
      observationMode: ObservationMode;
      coolingStrength: number;
    };

export interface ParetoSchedulerRow {
  schedulerId: string;
  schedulerName: string;
  shortLabel: string;
  summaries: BenchmarkRunSummary[];
}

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
      type: 'AB_SUITE_RESULT';
      socId: string;
      summariesA: BenchmarkRunSummary[];
      summariesB: BenchmarkRunSummary[];
    }
  | {
      type: 'PARETO_MATRIX_RESULT';
      socId: string;
      rows: ParetoSchedulerRow[];
      crossSocBalancedBaseline?: Record<string, number>;
    }
  | {
      type: 'CROSS_SOC_COMPARATOR_RESULT';
      schedulerId: string;
      rows: CrossSoCScoreComparison[];
    }
  | {
      type: 'STATE';
      running: boolean;
      coolingStrength: number;
      isOfficialEligible: boolean;
    };

function resolveOfficialSettings(
  suiteType: SuiteType,
  observationMode: ObservationMode,
  coolingStrength: number,
  seed: string,
): { mode: ObservationMode; cooling: number; resolvedSeed: string } {
  if (suiteType === 'official_hidden') {
    const pool = getSeedPoolForSuite('official_hidden');
    return {
      mode: 'blind',
      cooling: 50,
      resolvedSeed: pool.includes(seed) ? seed : pool[0]!,
    };
  }
  return { mode: observationMode, cooling: coolingStrength, resolvedSeed: seed };
}

function runFourTierSuite(
  socId: string,
  schedulerId: string,
  suiteType: SuiteType,
  seed: string,
  observationMode: ObservationMode,
  coolingStrength: number,
): BenchmarkRunSummary[] {
  const soc = getSoCById(socId);
  const scheduler = getSchedulerById(schedulerId);
  const { mode, cooling, resolvedSeed } = resolveOfficialSettings(
    suiteType,
    observationMode,
    coolingStrength,
    seed,
  );
  const summaries: BenchmarkRunSummary[] = [];

  for (const tierMeta of WORKLOAD_TIERS) {
    const workload = generateWorkload({
      tier: tierMeta.id,
      seed: resolvedSeed,
      suiteType,
    });
    const benchEngine = new SimulationEngine({
      soc,
      scheduler,
      workload,
      observationMode: mode,
      coolingStrength: cooling,
      tEnvC: workload.tEnvC,
    });
    const metrics = benchEngine.runToCompletion();
    const score = scoreSimulation(metrics, soc, tierMeta.id);
    summaries.push({
      socId: soc.id,
      socName: soc.name,
      schedulerId: scheduler.id,
      schedulerName: scheduler.name,
      workloadTier: tierMeta.id,
      seed: resolvedSeed,
      observationMode: mode,
      coolingStrength: cooling,
      simVersion: SIM_VERSION,
      metrics,
      score,
    });
  }
  return summaries;
}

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
      const suiteType: SuiteType = msg.suiteType ?? 'dev';
      const { mode, cooling, resolvedSeed } = resolveOfficialSettings(
        suiteType,
        msg.observationMode,
        msg.coolingStrength,
        msg.seed,
      );
      const workload = generateWorkload({
        tier: msg.workloadTier,
        seed: resolvedSeed,
        suiteType,
        durationMs: msg.durationMs,
      });
      activeConfig = {
        ...msg,
        suiteType,
        seed: resolvedSeed,
        observationMode: mode,
        coolingStrength: cooling,
      };
      speed = Math.max(0.25, msg.speed);
      engine = new SimulationEngine({
        soc,
        scheduler,
        workload,
        observationMode: mode,
        coolingStrength: cooling,
        tEnvC: workload.tEnvC,
      });
      // 先跑 1 batch 讓畫面立即呈現有效狀態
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
      const suiteType: SuiteType = msg.suiteType ?? 'dev';
      const summaries = runFourTierSuite(
        msg.socId,
        msg.schedulerId,
        suiteType,
        msg.seed,
        msg.observationMode,
        msg.coolingStrength,
      );
      const out: WorkerOutboundMessage = {
        type: 'SUITE_RESULT',
        summaries,
      };
      self.postMessage(out);
      break;
    }
    case 'RUN_AB_SUITE': {
      const suiteType: SuiteType = msg.suiteType ?? 'dev';
      const summariesA = runFourTierSuite(
        msg.socId,
        msg.schedulerAId,
        suiteType,
        msg.seed,
        msg.observationMode,
        msg.coolingStrength,
      );
      const summariesB = runFourTierSuite(
        msg.socId,
        msg.schedulerBId,
        suiteType,
        msg.seed,
        msg.observationMode,
        msg.coolingStrength,
      );
      const out: WorkerOutboundMessage = {
        type: 'AB_SUITE_RESULT',
        socId: msg.socId,
        summariesA,
        summariesB,
      };
      self.postMessage(out);
      break;
    }
    case 'RUN_PARETO_MATRIX': {
      const suiteType: SuiteType = msg.suiteType ?? 'dev';
      const rows: ParetoSchedulerRow[] = ALL_SCHEDULERS.map((sch) => ({
        schedulerId: sch.id,
        schedulerName: sch.name,
        shortLabel: sch.shortLabel,
        summaries: runFourTierSuite(
          msg.socId,
          sch.id,
          suiteType,
          msg.seed,
          msg.observationMode,
          msg.coolingStrength,
        ),
      }));
      const out: WorkerOutboundMessage = {
        type: 'PARETO_MATRIX_RESULT',
        socId: msg.socId,
        rows,
      };
      self.postMessage(out);
      break;
    }
    case 'RUN_CROSS_SOC_COMPARATOR': {
      const suiteType: SuiteType = msg.suiteType ?? 'dev';
      const rows: CrossSoCScoreComparison[] = ALL_SOCS.map((soc) => {
        const targetSummaries = runFourTierSuite(
          soc.id,
          msg.schedulerId,
          suiteType,
          msg.seed,
          msg.observationMode,
          msg.coolingStrength,
        );
        const targetAgg = computeCrossScenarioAggregate(targetSummaries.map((s) => s.score));
        const baseAgg =
          msg.schedulerId === 'balanced'
            ? targetAgg
            : computeCrossScenarioAggregate(
                runFourTierSuite(
                  soc.id,
                  'balanced',
                  suiteType,
                  msg.seed,
                  msg.observationMode,
                  msg.coolingStrength,
                ).map((s) => s.score),
              );
        return buildCrossSoCComparison({
          soc,
          absoluteTotal: targetAgg.finalAggregate,
          baselineTotal: baseAgg.finalAggregate,
          fluency: targetAgg.avgFluency,
          thermal: targetAgg.avgThermal,
          efficiency: targetAgg.avgEfficiency,
          speed: targetAgg.avgSpeed,
        });
      });
      const out: WorkerOutboundMessage = {
        type: 'CROSS_SOC_COMPARATOR_RESULT',
        schedulerId: msg.schedulerId,
        rows,
      };
      self.postMessage(out);
      break;
    }
  }
};

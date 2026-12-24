import { scoreSimulation } from '../scoring/formula';
import { SimulationEngine } from '../sim/engine';
import {
  SIM_VERSION,
  type BenchmarkRunSummary,
  type ObservationMode,
  type SoCProfile,
  type SuiteType,
} from '../sim/types';
import { generateWorkload } from '../workloads/generator';
import { getSeedPoolForSuite, WORKLOAD_TIERS } from '../workloads/suites';
import { SandboxWorkerHost, type SandboxFailureStatus, type WorkerFactory } from './sandbox-host';

export interface SandboxEvalProgress {
  tierIndex: number;
  tierTotal: number;
  tierLabel: string;
  elapsedMs: number;
  durationMs: number;
  violations: number;
}

export interface SandboxEvalResult {
  ok: boolean;
  codeHash: string;
  status?: SandboxFailureStatus | 'CANCELLED';
  error?: string;
  lastTickMs?: number;
  violations: number;
  workerRebuildCount: number;
  summaries: BenchmarkRunSummary[];
  durationMs: number;
  suiteType: SuiteType;
  seed: string;
}

const SANDBOX_NOOP_SCHEDULER = {
  id: 'custom-sandbox',
  name: '自訂沙盒調度器',
  shortLabel: 'Custom*',
  styleDisclaimer: '使用者或 LLM 提交之獨立 Blob Web Worker 沙盒調度腳本。',
  decide: () => ({ coreAssignments: {}, clusterFreqMhz: {} }),
};

/**
 * 以因果逐 tick（1ms）方式驅動隔離 Blob Worker 沙盒執行四級負載評測。
 * - 若 suiteType === 'official_hidden'，強制鎖定 blind 與 coolingStrength = 50 並套用微擾 tEnvC。
 * - 任一步驟遇同步無窮迴圈（while(true){}）立即 worker.terminate() 並回報 TIMEOUT_TERMINATED。
 */
export async function runSandboxSuiteEvaluation(params: {
  userCode: string;
  soc: SoCProfile;
  suiteType: SuiteType;
  seed: string;
  observationMode: ObservationMode;
  coolingStrength: number;
  durationMs?: number;
  batchTimeoutMs?: number;
  initTimeoutMs?: number;
  workerFactory?: WorkerFactory;
  signal?: AbortSignal;
  onProgress?: (progress: SandboxEvalProgress) => void;
}): Promise<SandboxEvalResult> {
  const host = new SandboxWorkerHost({
    workerFactory: params.workerFactory,
    batchTimeoutMs: params.batchTimeoutMs ?? 50,
    initTimeoutMs: params.initTimeoutMs ?? 400,
  });

  const resolvedSuite = params.suiteType;
  const seedPool = getSeedPoolForSuite(resolvedSuite);
  const resolvedSeed =
    resolvedSuite === 'official_hidden' && !seedPool.includes(params.seed)
      ? seedPool[0]!
      : params.seed;
  const resolvedMode: ObservationMode =
    resolvedSuite === 'official_hidden' ? 'blind' : params.observationMode;
  const resolvedCooling = resolvedSuite === 'official_hidden' ? 50 : params.coolingStrength;
  const durationMs = params.durationMs ?? 30000;

  let totalViolations = 0;
  const summaries: BenchmarkRunSummary[] = [];

  try {
    const initRes = await host.init(params.userCode, params.soc);
    if (!initRes.ok) {
      return {
        ok: false,
        codeHash: initRes.codeHash,
        status: initRes.status,
        error: initRes.error,
        violations: 0,
        workerRebuildCount: host.workerRebuildCount,
        summaries: [],
        durationMs,
        suiteType: resolvedSuite,
        seed: resolvedSeed,
      };
    }

    for (let ti = 0; ti < WORKLOAD_TIERS.length; ti += 1) {
      if (params.signal?.aborted) {
        return {
          ok: false,
          codeHash: host.currentCodeHash,
          status: 'CANCELLED',
          error: '使用者已取消沙盒評測',
          violations: totalViolations,
          workerRebuildCount: host.workerRebuildCount,
          summaries,
          durationMs,
          suiteType: resolvedSuite,
          seed: resolvedSeed,
        };
      }

      const tierMeta = WORKLOAD_TIERS[ti]!;
      const workload = generateWorkload({
        tier: tierMeta.id,
        seed: resolvedSeed,
        suiteType: resolvedSuite,
        durationMs,
      });
      const engine = new SimulationEngine({
        soc: params.soc,
        scheduler: SANDBOX_NOOP_SCHEDULER,
        workload,
        observationMode: resolvedMode,
        coolingStrength: resolvedCooling,
        tEnvC: workload.tEnvC,
      });

      // 每個負載等級重新呼叫 init 以確保 reset(soc) 隔離，不跨級殘留狀態
      if (ti > 0) {
        const reinit = await host.init(params.userCode, params.soc);
        if (!reinit.ok) {
          return {
            ok: false,
            codeHash: reinit.codeHash,
            status: reinit.status,
            error: reinit.error,
            violations: totalViolations,
            workerRebuildCount: host.workerRebuildCount,
            summaries,
            durationMs,
            suiteType: resolvedSuite,
            seed: resolvedSeed,
          };
        }
      }

      let stepCounter = 0;
      while (!engine.isFinished) {
        if (params.signal?.aborted) {
          return {
            ok: false,
            codeHash: host.currentCodeHash,
            status: 'CANCELLED',
            error: '使用者已取消沙盒評測',
            violations: totalViolations,
            workerRebuildCount: host.workerRebuildCount,
            summaries,
            durationMs,
            suiteType: resolvedSuite,
            seed: resolvedSeed,
          };
        }

        const prep = engine.prepareStep();
        if (!prep) break;

        const out = await host.runOne(prep.obs);
        if (!out.ok || !out.decision) {
          return {
            ok: false,
            codeHash: host.currentCodeHash,
            status: out.status,
            error: out.error,
            lastTickMs: out.lastTickMs,
            violations: totalViolations,
            workerRebuildCount: host.workerRebuildCount,
            summaries,
            durationMs,
            suiteType: resolvedSuite,
            seed: resolvedSeed,
          };
        }

        totalViolations += out.violations;
        engine.commitStep(out.decision, prep.tickStart, prep.tickEnd, prep.dtMs, out.violations);
        stepCounter += 1;

        if (params.onProgress && stepCounter % 500 === 0) {
          params.onProgress({
            tierIndex: ti,
            tierTotal: WORKLOAD_TIERS.length,
            tierLabel: tierMeta.shortLabel,
            elapsedMs: engine.currentTimeMs,
            durationMs: workload.durationMs,
            violations: totalViolations,
          });
        }
      }

      const metrics = engine.getMetrics();
      const score = scoreSimulation(metrics, params.soc, tierMeta.id);
      summaries.push({
        socId: params.soc.id,
        socName: params.soc.name,
        schedulerId: 'custom-sandbox',
        schedulerName: `自訂沙盒 (${host.currentCodeHash.slice(0, 8)})`,
        workloadTier: tierMeta.id,
        seed: resolvedSeed,
        observationMode: resolvedMode,
        coolingStrength: resolvedCooling,
        simVersion: SIM_VERSION,
        metrics,
        score,
      });

      params.onProgress?.({
        tierIndex: ti,
        tierTotal: WORKLOAD_TIERS.length,
        tierLabel: tierMeta.shortLabel,
        elapsedMs: workload.durationMs,
        durationMs: workload.durationMs,
        violations: totalViolations,
      });
    }

    return {
      ok: true,
      codeHash: host.currentCodeHash,
      violations: totalViolations,
      workerRebuildCount: host.workerRebuildCount,
      summaries,
      durationMs,
      suiteType: resolvedSuite,
      seed: resolvedSeed,
    };
  } finally {
    host.dispose();
  }
}

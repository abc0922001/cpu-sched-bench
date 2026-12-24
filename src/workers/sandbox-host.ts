import type { SchedulerDecision, SchedulerObservation, SoCProfile } from '../sim/types';
import {
  buildSandboxWorkerScript,
  computeCodeHashSha256,
  sanitizeSchedulerDecision,
} from './sandbox-bootstrap';

export type SandboxFailureStatus =
  | 'SYNTAX_OR_INIT_ERROR'
  | 'RUNTIME_ERROR'
  | 'TIMEOUT_TERMINATED';

export interface SandboxWorkerLike {
  postMessage(message: unknown): void;
  terminate(): void;
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
}

export interface SandboxBatchOutcome {
  ok: boolean;
  status?: SandboxFailureStatus;
  error?: string;
  lastTickMs?: number;
  decisions?: SchedulerDecision[];
  violations: number;
  terminatedAndNeedsRebuild?: boolean;
}

export type WorkerFactory = (script: string) => SandboxWorkerLike;

const blobUrlsByWorker = new WeakMap<SandboxWorkerLike, string>();

function revokeWorkerBlobUrl(worker: SandboxWorkerLike): void {
  const url = blobUrlsByWorker.get(worker);
  if (url) {
    URL.revokeObjectURL(url);
    blobUrlsByWorker.delete(worker);
  }
}

function defaultBlobWorkerFactory(script: string): SandboxWorkerLike {
  const blob = new Blob([script], { type: 'text/javascript' });
  const url = URL.createObjectURL(blob);
  const worker = new Worker(url, { type: 'module' });
  blobUrlsByWorker.set(worker, url);
  return worker;
}

/**
 * 獨立 Blob Worker 管理者：
 * - 每個 batch/step 啟動 watchdog 逾時計時器（預設 50ms，init 預設 400ms）。
 * - 若遇同步無窮迴圈（while(true){}）立即呼叫 worker.terminate() 釋放執行緒，
 *   標記 TIMEOUT_TERMINATED 並於下次 init() 自動冷重建全新 Worker。
 * - Host 端再做一次 sanitizeSchedulerDecision 雙重邊界驗證與鉗制。
 */
export class SandboxWorkerHost {
  private worker: SandboxWorkerLike | null = null;
  private codeHash = '';
  private lastTickMs = -1;
  private batchCounter = 0;
  private rebuildCount = 0;
  private readonly factory: WorkerFactory;
  private readonly batchTimeoutMs: number;
  private readonly initTimeoutMs: number;

  constructor(options?: {
    workerFactory?: WorkerFactory;
    batchTimeoutMs?: number;
    initTimeoutMs?: number;
  }) {
    this.factory = options?.workerFactory ?? defaultBlobWorkerFactory;
    this.batchTimeoutMs = options?.batchTimeoutMs ?? 50;
    this.initTimeoutMs = options?.initTimeoutMs ?? 400;
  }

  get currentCodeHash(): string {
    return this.codeHash;
  }

  get workerRebuildCount(): number {
    return this.rebuildCount;
  }

  get isAlive(): boolean {
    return this.worker !== null;
  }

  async init(userCode: string, soc: SoCProfile): Promise<{
    ok: boolean;
    codeHash: string;
    status?: SandboxFailureStatus;
    error?: string;
  }> {
    this.dispose();
    this.lastTickMs = -1;
    this.codeHash = await computeCodeHashSha256(userCode);
    const script = buildSandboxWorkerScript(userCode);

    let worker: SandboxWorkerLike;
    try {
      worker = this.factory(script);
    } catch (err) {
      return {
        ok: false,
        codeHash: this.codeHash,
        status: 'SYNTAX_OR_INIT_ERROR',
        error: err instanceof Error ? err.message : String(err),
      };
    }

    this.worker = worker;
    this.rebuildCount += 1;

    return new Promise((resolve) => {
      let settled = false;
      const timer = globalThis.setTimeout(() => {
        if (settled) return;
        settled = true;
        this.dispose();
        resolve({
          ok: false,
          codeHash: this.codeHash,
          status: 'TIMEOUT_TERMINATED',
          error: `初始化逾時（>${this.initTimeoutMs}ms），已強制終止 Worker`,
        });
      }, this.initTimeoutMs);

      worker.onmessage = (event) => {
        if (settled) return;
        const data = event.data as Record<string, unknown>;
        if (data?.type === 'READY') {
          settled = true;
          globalThis.clearTimeout(timer);
          revokeWorkerBlobUrl(worker);
          resolve({ ok: true, codeHash: this.codeHash });
        } else if (data?.type === 'INIT_ERROR') {
          settled = true;
          globalThis.clearTimeout(timer);
          this.dispose();
          resolve({
            ok: false,
            codeHash: this.codeHash,
            status: 'SYNTAX_OR_INIT_ERROR',
            error: String(data.error ?? '語法或初始化錯誤'),
          });
        }
      };

      worker.onerror = (err) => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timer);
        this.dispose();
        resolve({
          ok: false,
          codeHash: this.codeHash,
          status: 'SYNTAX_OR_INIT_ERROR',
          error: err.message || 'Worker 載入錯誤',
        });
      };

      worker.postMessage({ type: 'INIT', soc: structuredClone(soc) });
    });
  }

  async runBatch(observations: readonly SchedulerObservation[]): Promise<SandboxBatchOutcome> {
    if (!this.worker) {
      return {
        ok: false,
        status: 'SYNTAX_OR_INIT_ERROR',
        error: '沙盒 Worker 尚未啟動或已終止',
        lastTickMs: this.lastTickMs,
        violations: 0,
      };
    }

    const worker = this.worker;
    const batchId = this.batchCounter + 1;
    this.batchCounter = batchId;
    const startTick = observations[0]?.timeMs ?? this.lastTickMs;
    this.lastTickMs = startTick;

    return new Promise((resolve) => {
      let settled = false;
      const timer = globalThis.setTimeout(() => {
        if (settled) return;
        settled = true;
        this.dispose();
        resolve({
          ok: false,
          status: 'TIMEOUT_TERMINATED',
          error: `單批執行逾時（>${this.batchTimeoutMs}ms，偵測到同步無窮迴圈或阻塞），已強制 terminate() Worker`,
          lastTickMs: this.lastTickMs,
          violations: 0,
          terminatedAndNeedsRebuild: true,
        });
      }, this.batchTimeoutMs);

      worker.onmessage = (event) => {
        if (settled) return;
        const data = event.data as Record<string, unknown>;
        if (data?.type === 'DECISIONS' && data.batchId === batchId) {
          settled = true;
          globalThis.clearTimeout(timer);
          const rawDecisions = Array.isArray(data.decisions) ? data.decisions : [];
          let totalViolations = 0;
          const sanitized: SchedulerDecision[] = [];

          for (let i = 0; i < observations.length; i += 1) {
            const obs = observations[i]!;
            const { decision, violations } = sanitizeSchedulerDecision(rawDecisions[i], obs);
            sanitized.push(decision);
            totalViolations += violations;
          }

          if (observations.length > 0) {
            this.lastTickMs = observations[observations.length - 1]!.timeMs;
          }
          resolve({
            ok: true,
            decisions: sanitized,
            violations: totalViolations,
          });
        } else if (data?.type === 'RUNTIME_ERROR') {
          settled = true;
          globalThis.clearTimeout(timer);
          this.dispose();
          resolve({
            ok: false,
            status: 'RUNTIME_ERROR',
            error: String(data.error ?? '執行期例外'),
            lastTickMs: typeof data.tickMs === 'number' ? data.tickMs : this.lastTickMs,
            violations: 0,
          });
        }
      };

      worker.onerror = (err) => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timer);
        this.dispose();
        resolve({
          ok: false,
          status: 'RUNTIME_ERROR',
          error: err.message || 'Worker 執行期錯誤',
          lastTickMs: this.lastTickMs,
          violations: 0,
        });
      };

      worker.postMessage({ type: 'RUN_BATCH', batchId, observations });
    });
  }

  async runOne(observation: SchedulerObservation): Promise<{
    ok: boolean;
    status?: SandboxFailureStatus;
    error?: string;
    lastTickMs?: number;
    decision?: SchedulerDecision;
    violations: number;
    terminatedAndNeedsRebuild?: boolean;
  }> {
    if (!this.worker) {
      return {
        ok: false,
        status: 'SYNTAX_OR_INIT_ERROR',
        error: '沙盒 Worker 尚未啟動或已終止',
        lastTickMs: this.lastTickMs,
        violations: 0,
      };
    }

    const worker = this.worker;
    const batchId = this.batchCounter + 1;
    this.batchCounter = batchId;
    this.lastTickMs = observation.timeMs;

    return new Promise((resolve) => {
      let settled = false;
      const timer = globalThis.setTimeout(() => {
        if (settled) return;
        settled = true;
        this.dispose();
        resolve({
          ok: false,
          status: 'TIMEOUT_TERMINATED',
          error: `單步執行逾時（>${this.batchTimeoutMs}ms，偵測到同步無窮迴圈或阻塞），已強制 terminate() Worker`,
          lastTickMs: this.lastTickMs,
          violations: 0,
          terminatedAndNeedsRebuild: true,
        });
      }, this.batchTimeoutMs);

      worker.onmessage = (event) => {
        if (settled) return;
        const data = event.data as Record<string, unknown>;
        if (data?.type === 'DECISION' && data.batchId === batchId) {
          settled = true;
          globalThis.clearTimeout(timer);
          const { decision, violations } = sanitizeSchedulerDecision(data.decision, observation);
          resolve({ ok: true, decision, violations });
        } else if (data?.type === 'RUNTIME_ERROR') {
          settled = true;
          globalThis.clearTimeout(timer);
          this.dispose();
          resolve({
            ok: false,
            status: 'RUNTIME_ERROR',
            error: String(data.error ?? '執行期例外'),
            lastTickMs: typeof data.tickMs === 'number' ? data.tickMs : this.lastTickMs,
            violations: 0,
          });
        }
      };

      worker.onerror = (err) => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timer);
        this.dispose();
        resolve({
          ok: false,
          status: 'RUNTIME_ERROR',
          error: err.message || 'Worker 執行期錯誤',
          lastTickMs: this.lastTickMs,
          violations: 0,
        });
      };

      worker.postMessage({ type: 'RUN_ONE', batchId, observation });
    });
  }

  dispose(): void {
    if (this.worker) {
      revokeWorkerBlobUrl(this.worker);
      this.worker.onmessage = null;
      this.worker.onerror = null;
      this.worker.terminate();
      this.worker = null;
    }
  }
}

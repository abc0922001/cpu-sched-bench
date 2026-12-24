import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import type { SchedulerObservation } from '../src/sim/types';
import { googleTensorG5 } from '../src/socs/tensor-g5';
import {
  buildSandboxWorkerScript,
  computeCodeHashSha256,
  sanitizeSchedulerDecision,
} from '../src/workers/sandbox-bootstrap';
import {
  SandboxWorkerHost,
  type SandboxWorkerLike,
  type WorkerFactory,
} from '../src/workers/sandbox-host';

function makeObs(timeMs = 10): SchedulerObservation {
  return {
    timeMs,
    tickMs: 1,
    mode: 'blind',
    clusters: [
      {
        id: 'little',
        tier: 'little',
        currentFreqMhz: 1000,
        maxAllowedFreqMhz: 1800,
        oppsMhz: [800, 1000, 1400, 1800, 2200],
      },
      {
        id: 'prime',
        tier: 'prime',
        currentFreqMhz: 2000,
        maxAllowedFreqMhz: 3000,
        oppsMhz: [1200, 2000, 3000, 3600],
      },
    ],
    cores: [
      { coreId: 0, clusterId: 'little', tier: 'little', activeTaskId: null, utilization: 0 },
      { coreId: 1, clusterId: 'prime', tier: 'prime', activeTaskId: null, utilization: 0 },
    ],
    thermal: {
      tCoreC: 50,
      tSkinC: 36,
      thermalHeadroom: 0.7,
      thermalCapRatio: 0.85,
    },
    tasks: [
      {
        id: 101,
        kind: 'ui_frame',
        priority: 2,
        arrivalMs: 0,
        deadlineMs: 8.3333,
        runtimeMs: 1,
        runnableMs: 2,
        ewmaUtil: 700,
        recentWindowDemand: 750,
        ioWaitRatio: 0,
        isFrameCritical: true,
        frameId: 1,
        prevCoreId: 1,
        state: 'runnable',
      },
    ],
  };
}

class StubWorker implements SandboxWorkerLike {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  terminated = false;

  constructor(private readonly onPost: (msg: Record<string, unknown>, worker: StubWorker) => void) {}

  postMessage(message: unknown): void {
    if (this.terminated) return;
    this.onPost(message as Record<string, unknown>, this);
  }

  terminate(): void {
    this.terminated = true;
  }

  emit(data: unknown): void {
    if (this.terminated) return;
    this.onmessage?.({ data } as MessageEvent<unknown>);
  }
}

describe('sandbox-bootstrap & sandbox-host', () => {
  it('sanitizeSchedulerDecision clamps out-of-range freqs, invalid cores, duplicate tasks, and NaN', () => {
    const obs = makeObs();
    const { decision, violations } = sanitizeSchedulerDecision(
      {
        coreAssignments: {
          0: 101,
          1: 101, // 重複指派
          99: 101, // 非法 coreId
        },
        clusterFreqMhz: {
          little: 2200, // 超過 maxAllowedFreqMhz (1800)
          prime: Number.NaN, // 非法數值
          ghost: 1500, // 不存在叢集
        },
      },
      obs,
    );

    expect(decision.coreAssignments[0]).toBe(101);
    expect(decision.coreAssignments[1]).toBeNull();
    expect(decision.coreAssignments[99]).toBeUndefined();
    expect(decision.clusterFreqMhz.little).toBe(1800);
    expect(decision.clusterFreqMhz.prime).toBe(2000);
    expect(decision.clusterFreqMhz.ghost).toBeUndefined();
    expect(violations).toBe(5);
  });

  it('computeCodeHashSha256 normalizes CRLF/whitespace and produces 16-hex digest', async () => {
    const h1 = await computeCodeHashSha256('function decide(obs) {\r\n  return {};\r\n}  ');
    const h2 = await computeCodeHashSha256('function decide(obs) {\n  return {};\n}');
    expect(h1).toBe(h2);
    expect(h1).toMatch(/^[0-9a-f]{16}$/);
  });

  it('buildSandboxWorkerScript runs in vm, blocks external APIs, and clamps returns', async () => {
    const messages: Record<string, unknown>[] = [];
    const userCode = `
      function reset(soc) {}
      function decide(obs) {
        let blocked = false;
        try { fetch('https://example.com'); } catch (e) { blocked = true; }
        if (!blocked) throw new Error('fetch should be blocked');
        return {
          coreAssignments: { 0: 101, 1: 101 },
          clusterFreqMhz: { little: 99999, prime: 100 }
        };
      }
    `;
    const script = buildSandboxWorkerScript(userCode);
    const selfObj: Record<string, unknown> = {
      postMessage: (m: Record<string, unknown>) => messages.push(m),
      fetch: () => 'real-fetch',
      XMLHttpRequest: function Xhr() {},
    };
    const context = vm.createContext({ self: selfObj, console });
    vm.runInContext(script, context);

    const onmessage = selfObj.onmessage as (e: { data: unknown }) => void;
    onmessage({ data: { type: 'INIT', soc: googleTensorG5 } });
    expect(messages[0]?.type).toBe('READY');

    onmessage({ data: { type: 'RUN_ONE', batchId: 1, observation: makeObs() } });
    const res = messages[1]!;
    expect(res.type).toBe('DECISION');
    expect(res.violations).toBe(3); // duplicate task + little > max + prime < min
    const dec = res.decision as {
      coreAssignments: Record<number, number | null>;
      clusterFreqMhz: Record<string, number>;
    };
    expect(dec.coreAssignments[0]).toBe(101);
    expect(dec.coreAssignments[1]).toBeNull();
    expect(dec.clusterFreqMhz.little).toBe(1800);
    expect(dec.clusterFreqMhz.prime).toBe(1200);
  });

  it('SandboxWorkerHost catches syntax/missing decide, runtime exceptions, and while(true){} terminate + rebuild', async () => {
    const created: StubWorker[] = [];
    let mode: 'syntax' | 'throw' | 'hang' | 'ok' = 'syntax';

    const factory: WorkerFactory = () => {
      const w = new StubWorker((msg, self) => {
        if (msg.type === 'INIT') {
          if (mode === 'syntax') {
            self.emit({ type: 'INIT_ERROR', error: '必須定義函式 decide(obs)' });
          } else {
            self.emit({ type: 'READY' });
          }
        } else if (msg.type === 'RUN_ONE' || msg.type === 'RUN_BATCH') {
          if (mode === 'throw') {
            self.emit({ type: 'RUNTIME_ERROR', error: 'boom', tickMs: 42 });
          } else if (mode === 'ok') {
            if (msg.type === 'RUN_ONE') {
              self.emit({
                type: 'DECISION',
                batchId: msg.batchId,
                decision: { coreAssignments: { 0: 101 }, clusterFreqMhz: { little: 9999 } },
                violations: 1,
              });
            }
          }
          // mode === 'hang': intentionally never reply (simulating while(true){})
        }
      });
      created.push(w);
      return w;
    };

    const host = new SandboxWorkerHost({
      workerFactory: factory,
      batchTimeoutMs: 25,
      initTimeoutMs: 50,
    });

    // 1. 語法或缺少 decide 錯誤
    const badInit = await host.init('const x = 1;', googleTensorG5);
    expect(badInit.ok).toBe(false);
    expect(badInit.status).toBe('SYNTAX_OR_INIT_ERROR');
    expect(created[0]?.terminated).toBe(true);

    // 2. 執行期例外
    mode = 'throw';
    const throwInit = await host.init('function decide() { throw new Error("boom"); }', googleTensorG5);
    expect(throwInit.ok).toBe(true);
    const throwRes = await host.runOne(makeObs(42));
    expect(throwRes.ok).toBe(false);
    expect(throwRes.status).toBe('RUNTIME_ERROR');
    expect(throwRes.lastTickMs).toBe(42);
    expect(created[1]?.terminated).toBe(true);

    // 3. while(true){} 逾時強制 terminate()
    mode = 'hang';
    const hangInit = await host.init('function decide() { while (true) {} }', googleTensorG5);
    expect(hangInit.ok).toBe(true);
    const hangRes = await host.runOne(makeObs(17));
    expect(hangRes.ok).toBe(false);
    expect(hangRes.status).toBe('TIMEOUT_TERMINATED');
    expect(hangRes.terminatedAndNeedsRebuild).toBe(true);
    expect(hangRes.lastTickMs).toBe(17);
    expect(created[2]?.terminated).toBe(true);
    expect(host.isAlive).toBe(false);

    // 4. 冷重建全新 Worker 並正常回傳（且 Host 端再次鉗制頻率）
    mode = 'ok';
    const okInit = await host.init('function decide(obs) { return {}; }', googleTensorG5);
    expect(okInit.ok).toBe(true);
    expect(host.workerRebuildCount).toBe(4);
    const okRes = await host.runOne(makeObs(0));
    expect(okRes.ok).toBe(true);
    expect(okRes.decision?.clusterFreqMhz.little).toBe(1800);
    expect(okRes.violations).toBe(1);
    host.dispose();
  });
});

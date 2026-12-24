import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ALL_SCHEDULERS } from '../src/schedulers/index';
import {
  buildCrossSoCComparison,
  computeOppDynamicEnergySpreadRatio,
} from '../src/scoring/comparator';
import { SimulationEngine } from '../src/sim/engine';
import { PROMPT_VERSION, SIM_VERSION, type LeaderboardEntry } from '../src/sim/types';
import { ALL_SOCS, validateSoCProfile } from '../src/socs/registry';
import { buildFilledPromptText, renderLeaderboardTableBody } from '../src/ui/arena-phase2';
import { computeParetoFrontier } from '../src/ui/canvas-pareto';
import {
  exportLeaderboardJson,
  filterLeaderboardEntries,
  parseImportedLeaderboardJson,
} from '../src/ui/leaderboard';
import { scoreSimulation } from '../src/scoring/formula';
import { generateWorkload } from '../src/workloads/generator';
import {
  OFFICIAL_HIDDEN_SEEDS,
  deriveOfficialPerturbation,
} from '../src/workloads/suites';

describe('Phase 2 SoCs, schedulers, hidden seeds, prompt contract, comparator, and leaderboard', () => {
  it('validates all 8 SoCs provenance rules and 7 schedulers style disclaimers', () => {
    expect(ALL_SOCS.length).toBe(8);
    const ids = new Set(ALL_SOCS.map((s) => s.id));
    expect(ids.size).toBe(8);

    for (const soc of ALL_SOCS) {
      expect(validateSoCProfile(soc), soc.id).toEqual([]);
      for (const p of soc.provenance) {
        if (p.confidence === 'high') {
          expect(p.sourceUrl).toMatch(/^https?:\/\/.+\/.+/);
        }
      }
      // 預設調度器必須存在於 ALL_SCHEDULERS
      expect(ALL_SCHEDULERS.some((s) => s.id === soc.defaultSchedulerId)).toBe(true);
    }

    expect(ALL_SCHEDULERS.length).toBe(7);
    expect(ALL_SCHEDULERS.some((s) => s.id === 'mtk-all-big-eas-style')).toBe(true);
    for (const sch of ALL_SCHEDULERS) {
      expect(sch.styleDisclaimer.length).toBeGreaterThan(5);
    }
  });

  it('produces deterministic official_hidden perturbation with tEnvC in [23,27] and applies tEnvC in engine', () => {
    const seed = OFFICIAL_HIDDEN_SEEDS[0]!;
    const p1 = deriveOfficialPerturbation(seed);
    const p2 = deriveOfficialPerturbation(seed);
    expect(p1).toEqual(p2);
    expect(p1.tEnvC).toBeGreaterThanOrEqual(23);
    expect(p1.tEnvC).toBeLessThanOrEqual(27);
    expect(p1.bgLaneDelta).toBeGreaterThanOrEqual(-1);
    expect(p1.bgLaneDelta).toBeLessThanOrEqual(1);

    const wDev = generateWorkload({ tier: 'heavy', seed, suiteType: 'dev', durationMs: 2000 });
    const wOffA = generateWorkload({ tier: 'heavy', seed, suiteType: 'official_hidden', durationMs: 2000 });
    const wOffB = generateWorkload({ tier: 'heavy', seed, suiteType: 'official_hidden', durationMs: 2000 });

    expect(wOffA.tasks).toEqual(wOffB.tasks);
    expect(wOffA.tEnvC).toBe(p1.tEnvC);
    expect(wDev.tEnvC).toBeUndefined();
    expect(wOffA.tasks[0]?.workUnits).not.toBe(wDev.tasks[0]?.workUnits);

    const engine = new SimulationEngine({
      soc: ALL_SOCS[0]!,
      scheduler: ALL_SCHEDULERS[2]!,
      workload: wOffA,
      observationMode: 'blind',
      coolingStrength: 50,
      tEnvC: wOffA.tEnvC,
    });
    const firstTick = engine.step();
    // 初始環境溫度會反映在第一個 tick 的起始溫度附近（遠離強制 25°C）
    expect(Math.abs(firstTick.tCoreC - p1.tEnvC)).toBeLessThan(1.5);
  });

  it('keeps docs/LLM_SCHEDULER_PROMPT.md aligned with SIM_VERSION, PROMPT_VERSION, and interface fields', () => {
    const promptDoc = readFileSync(
      resolve(process.cwd(), 'docs/LLM_SCHEDULER_PROMPT.md'),
      'utf8',
    );
    expect(promptDoc).toContain(PROMPT_VERSION);
    expect(promptDoc).toContain(SIM_VERSION);
    expect(promptDoc).toContain('general-cross-soc');
    expect(promptDoc).toContain('single-soc-specialized');

    const requiredFields = [
      'timeMs',
      'tickMs',
      'mode',
      'clusters',
      'cores',
      'thermal',
      'tasks',
      'maxAllowedFreqMhz',
      'oppsMhz',
      'coreId',
      'clusterId',
      'activeTaskId',
      'utilization',
      'tCoreC',
      'tSkinC',
      'thermalHeadroom',
      'thermalCapRatio',
      'recentWindowDemand',
      'ioWaitRatio',
      'isFrameCritical',
      'prevCoreId',
      'coreAssignments',
      'clusterFreqMhz',
      '{{SOC_NAME}}',
      '{{SOC_ID}}',
      '{{ARCH_SUMMARY}}',
      '{{CLUSTERS_SUMMARY}}',
      '{{R_CS}}',
      '{{R_SA}}',
      '{{T_CORE_SOFT}}',
      '{{T_SKIN_SOFT}}',
      'SoCProfile',
      'ipcFactor',
      'dynamicPowerMw',
      'voltageMv',
      'idlePowerMw',
      'leakageBaseMw',
      'dvfsTransitionUs',
      'migrationCostUs',
      'intraCluster',
      'interCluster',
      'tCoreSoftThrottleC',
      'tSkinSoftThrottleC',
      'minThrottleRatio',
    ];
    for (const token of requiredFields) {
      expect(promptDoc, `Missing contract field in prompt doc: ${token}`).toContain(token);
    }

    // 確保 UI 模板裁切後兩套提示詞皆仍完整保留 reset(soc) 與 decide(obs) 契約
    for (const tpl of ['general', 'single'] as const) {
      const filled = buildFilledPromptText(promptDoc, tpl, ALL_SOCS[0]!);
      expect(filled, `${tpl} missing SoCProfile`).toContain('SoCProfile');
      expect(filled, `${tpl} missing SchedulerObservation`).toContain('SchedulerObservation');
      expect(filled, `${tpl} missing SchedulerDecision`).toContain('SchedulerDecision');
    }
  });

  it('computes cross-SoC comparator delta and Pareto frontier accurately', () => {
    const a20 = ALL_SOCS.find((s) => s.id === 'apple-a20-pro')!;
    const spread = computeOppDynamicEnergySpreadRatio(a20);
    expect(spread).toBeGreaterThan(3);

    const comp = buildCrossSoCComparison({
      soc: a20,
      absoluteTotal: 85.4,
      baselineTotal: 82.1,
      fluency: 33.2,
      thermal: 27.1,
      efficiency: 14.0,
      speed: 11.1,
    });
    expect(comp.deltaVsBaseline).toBe(3.3);
    expect(comp.rSkinToEnvNomKPerW).toBe(a20.thermal.rSkinToEnvNomKPerW);

    const frontier = computeParetoFrontier(
      [
        { id: 'a', label: 'A', fluency: 30, thermal: 20, efficiency: 10, total: 60 },
        { id: 'b', label: 'B', fluency: 25, thermal: 18, efficiency: 9, total: 52 }, // 被 A 支配
        { id: 'c', label: 'C', fluency: 20, thermal: 28, efficiency: 15, total: 63 },
      ],
      'thermal',
    );
    expect(frontier.map((p) => p.id)).toEqual(['c', 'a']);
  });

  it('prevents Pixel* from dropping big cores on 4-cluster / All-Big-Core SoCs under heat', () => {
    const pixel = ALL_SCHEDULERS.find((s) => s.id === 'pixel-style')!;
    for (const socId of ['snapdragon-8s-gen4', 'dimensity-9400']) {
      const soc = ALL_SOCS.find((s) => s.id === socId)!;
      const wl = generateWorkload({ tier: 'extreme', seed: 'dev-01', suiteType: 'dev' });
      const eng = new SimulationEngine({
        soc,
        scheduler: pixel,
        workload: wl,
        observationMode: 'blind',
        coolingStrength: 50,
      });
      const sc = scoreSimulation(eng.runToCompletion(), soc, 'extreme');
      expect(sc.dropRate, `${socId} extreme dropRate`).toBeLessThan(0.03);
    }
  });

  it('validates leaderboard separation, strict bounds, and escapes HTML injection payloads', () => {
    const officialEntry: LeaderboardEntry = {
      id: 'lb-official-1',
      label: 'Pixel* Official',
      socId: 'tensor-g5',
      socName: 'Google Tensor G5',
      schedulerId: 'pixel-style',
      schedulerName: 'Pixel 風格',
      suiteType: 'official_hidden',
      seedSet: OFFICIAL_HIDDEN_SEEDS[0]!,
      observationMode: 'blind',
      coolingStrength: 50,
      durationMs: 30000,
      simVersion: SIM_VERSION,
      promptVersion: PROMPT_VERSION,
      codeHash: 'builtin',
      avgFluency: 33.4,
      avgThermal: 26.8,
      avgEfficiency: 15.6,
      avgSpeed: 11.3,
      dampingMultiplier: 0.99,
      totalScore: 86.2,
      deltaVsBaseline: 3.1,
      isOfficialEligible: true,
      timestamp: '2026-12-25T00:00:00.000Z',
    };

    const smoke10sEntry: LeaderboardEntry = {
      ...officialEntry,
      id: 'lb-smoke-1',
      label: 'Smoke <script>alert(1)</script> <iframe sandbox="allow-scripts"> \'quoted\'',
      durationMs: 10000,
      totalScore: 95.0,
      isOfficialEligible: false,
    };

    // 預設正式榜不得混入 10s 煙霧成績，all 分區則正式榜排序優先
    expect(filterLeaderboardEntries([smoke10sEntry, officialEntry], 'official').map((e) => e.id)).toEqual([
      'lb-official-1',
    ]);
    expect(filterLeaderboardEntries([smoke10sEntry, officialEntry], 'preview').map((e) => e.id)).toEqual([
      'lb-smoke-1',
    ]);
    expect(filterLeaderboardEntries([smoke10sEntry, officialEntry], 'all').map((e) => e.id)).toEqual([
      'lb-official-1',
      'lb-smoke-1',
    ]);

    // HTML 完整跳脫驗證（& < > " '）
    const rendered = renderLeaderboardTableBody([smoke10sEntry]);
    expect(rendered).not.toContain('<script>');
    expect(rendered).not.toContain('<iframe');
    expect(rendered).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(rendered).toContain('&lt;iframe sandbox=&quot;allow-scripts&quot;&gt;');
    expect(rendered).toContain('&#39;quoted&#39;');

    const json = exportLeaderboardJson([officialEntry]);
    const parsed = parseImportedLeaderboardJson(json);
    expect(parsed.ok).toBe(true);
    expect(parsed.entries.length).toBe(1);
    expect(parsed.rejectedCount).toBe(0);

    const mixed = JSON.stringify({
      entries: [
        officialEntry,
        smoke10sEntry,
        { ...officialEntry, id: 'bad-score', totalScore: 150 },
        { ...officialEntry, id: 'bad-flu', avgFluency: 40 },
        { ...officialEntry, id: 'bad-dur', durationMs: 50 },
        { ...officialEntry, id: 'bad-cool', coolingStrength: -5 },
        { ...officialEntry, id: 'bad-len', label: 'x'.repeat(200) },
        { id: 'bad', totalScore: 'NaN' },
        null,
      ],
    });
    const parsedMixed = parseImportedLeaderboardJson(mixed);
    expect(parsedMixed.ok).toBe(true);
    expect(parsedMixed.entries.length).toBe(2);
    expect(parsedMixed.rejectedCount).toBe(7);

    const broken = parseImportedLeaderboardJson('{not json');
    expect(broken.ok).toBe(false);
  });
});

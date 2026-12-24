import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ALL_SCHEDULERS } from '../src/schedulers/index';
import {
  CROSS_SOC_COMPARISON_NOTE,
  buildCrossSoCComparison,
  computeOppDynamicEnergySpreadRatio,
} from '../src/scoring/comparator';
import { computeCrossScenarioAggregate, scoreSimulation } from '../src/scoring/formula';
import { SimulationEngine } from '../src/sim/engine';
import { PROMPT_VERSION, SIM_VERSION, type BenchmarkRunSummary } from '../src/sim/types';
import { ALL_SOCS } from '../src/socs/registry';
import { generateWorkload } from '../src/workloads/generator';
import { WORKLOAD_TIERS } from '../src/workloads/suites';

const seed = 'dev-01';
const t0 = Date.now();
const allRuns: BenchmarkRunSummary[] = [];

for (const soc of ALL_SOCS) {
  for (const sch of ALL_SCHEDULERS) {
    for (const tier of WORKLOAD_TIERS) {
      const workload = generateWorkload({ tier: tier.id, seed, suiteType: 'dev' });
      const engine = new SimulationEngine({
        soc,
        scheduler: sch,
        workload,
        observationMode: 'blind',
        coolingStrength: 50,
        tEnvC: workload.tEnvC,
      });
      const metrics = engine.runToCompletion();
      const score = scoreSimulation(metrics, soc, tier.id);
      allRuns.push({
        socId: soc.id,
        socName: soc.name,
        schedulerId: sch.id,
        schedulerName: sch.name,
        workloadTier: tier.id,
        seed,
        observationMode: 'blind',
        coolingStrength: 50,
        simVersion: SIM_VERSION,
        metrics,
        score,
      });
    }
  }
}

const elapsedSec = ((Date.now() - t0) / 1000).toFixed(1);
const lines: string[] = [];
lines.push('# `cpu-sched-bench` Phase 2 全 8 顆 SoC 基準參考分數摘要表');
lines.push('');
lines.push(
  `> 產生時間：\`${new Date().toISOString().slice(0, 10)}\` · \`simVersion: ${SIM_VERSION}\` · \`promptVersion: ${PROMPT_VERSION}\` · Seed：\`${seed}\` · 視角：\`blind\` · 散熱：\`50%\` · 共 \`${allRuns.length}\` 組（8 SoCs × 7 Schedulers × 4 Tiers，耗時 \`${elapsedSec}s\`）`,
);
lines.push(`> ${CROSS_SOC_COMPARISON_NOTE}`);
lines.push('');

// 1. 總覽矩陣（絕對分 + Δ vs Balanced）
lines.push('## 1. 跨四級彙總分總覽矩陣（8 SoCs × 7 Schedulers，方案 A）');
lines.push('');
lines.push(
  '| SoC | `R_sa_nom` | 動態能耗倍率 | ' +
    ALL_SCHEDULERS.map((s) => `\`${s.shortLabel}\``).join(' | ') +
    ' |',
);
lines.push(
  '| :--- | ---: | ---: | ' + ALL_SCHEDULERS.map(() => '---:').join(' | ') + ' |',
);

const baselineBySoc = new Map<string, number>();
for (const soc of ALL_SOCS) {
  const bRuns = allRuns.filter((r) => r.socId === soc.id && r.schedulerId === 'balanced');
  const bAgg = computeCrossScenarioAggregate(bRuns.map((r) => r.score));
  baselineBySoc.set(soc.id, bAgg.finalAggregate);
}

for (const soc of ALL_SOCS) {
  const spread = computeOppDynamicEnergySpreadRatio(soc);
  const base = baselineBySoc.get(soc.id) ?? 0;
  const cells = ALL_SCHEDULERS.map((sch) => {
    const runs = allRuns.filter((r) => r.socId === soc.id && r.schedulerId === sch.id);
    const agg = computeCrossScenarioAggregate(runs.map((r) => r.score));
    const comp = buildCrossSoCComparison({
      soc,
      absoluteTotal: agg.finalAggregate,
      baselineTotal: base,
      fluency: agg.avgFluency,
      thermal: agg.avgThermal,
      efficiency: agg.avgEfficiency,
      speed: agg.avgSpeed,
    });
    const sign = comp.deltaVsBaseline >= 0 ? '+' : '';
    return sch.id === 'balanced'
      ? `**${comp.absoluteTotal.toFixed(1)}** (基準)`
      : `${comp.absoluteTotal.toFixed(1)} (${sign}${comp.deltaVsBaseline.toFixed(1)})`;
  });
  lines.push(
    `| ${soc.name} | ${soc.thermal.rSkinToEnvNomKPerW.toFixed(2)} | ${spread.toFixed(1)}× | ${cells.join(' | ')} |`,
  );
}
lines.push('');

// 2. WALT* 修正後明細（Snapdragon 8s Gen 3）
lines.push('## 2. `WALT*` 修正後明細驗證（Snapdragon 8s Gen 3）');
lines.push('');
lines.push('> 修正前 `WALT*` 因將高 `recentWindowDemand` 的 `bg_compute` 與 `interactive_burst` 混為同一優先佇列，造成 `heavy`/`extreme` 互動突發餓死（總分 `71.7`）。修正後嚴格分層如下：');
lines.push('');
lines.push('| 負載 | 總分 | 流暢 /35 | 溫控 /30 | 省電 /20 | 速度 /15 | 掉幀率 | 突發 p90 | 峰值 Core/Skin |');
lines.push('| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
const waltRuns = allRuns.filter(
  (r) => r.socId === 'snapdragon-8s-gen3' && r.schedulerId === 'walt-style',
);
for (const r of waltRuns) {
  lines.push(
    `| ${r.workloadTier} | ${r.score.total.toFixed(1)} | ${r.score.fluency.toFixed(1)} | ${r.score.thermal.toFixed(1)} | ${r.score.efficiency.toFixed(1)} | ${r.score.speed.toFixed(1)} | ${(r.score.dropRate * 100).toFixed(2)}% | ${r.score.burstP90Ms.toFixed(1)} ms | ${r.metrics.peakTCoreC.toFixed(1)} / ${r.metrics.peakTSkinC.toFixed(1)}°C |`,
  );
}
const waltAgg = computeCrossScenarioAggregate(waltRuns.map((r) => r.score));
lines.push(
  `| **跨四級彙總** | **${waltAgg.finalAggregate.toFixed(1)}** | ${waltAgg.avgFluency.toFixed(1)} | ${waltAgg.avgThermal.toFixed(1)} | ${waltAgg.avgEfficiency.toFixed(1)} | ${waltAgg.avgSpeed.toFixed(1)} | — | — | 阻尼 ×${waltAgg.dampingMultiplier.toFixed(3)} |`,
);
lines.push('');

// 3. 各 SoC 四維度分佈與預設風格表現
lines.push('## 3. 各 SoC 最高分策略與預設風格四維明細');
lines.push('');
lines.push('| SoC | 預設風格 | 預設總分 (Δ 基準) | 四維 (流暢/溫控/省電/速度) | 最高分策略 | 最高總分 |');
lines.push('| :--- | :--- | ---: | ---: | :--- | ---: |');
for (const soc of ALL_SOCS) {
  const base = baselineBySoc.get(soc.id) ?? 0;
  const rows = ALL_SCHEDULERS.map((sch) => {
    const runs = allRuns.filter((r) => r.socId === soc.id && r.schedulerId === sch.id);
    return { sch, agg: computeCrossScenarioAggregate(runs.map((r) => r.score)) };
  }).sort((a, b) => b.agg.finalAggregate - a.agg.finalAggregate);
  const def = rows.find((x) => x.sch.id === soc.defaultSchedulerId) ?? rows[0]!;
  const best = rows[0]!;
  const dDiff = def.agg.finalAggregate - base;
  const sign = dDiff >= 0 ? '+' : '';
  lines.push(
    `| ${soc.name} | \`${def.sch.shortLabel}\` | ${def.agg.finalAggregate.toFixed(1)} (${sign}${dDiff.toFixed(1)}) | ${def.agg.avgFluency.toFixed(1)}/${def.agg.avgThermal.toFixed(1)}/${def.agg.avgEfficiency.toFixed(1)}/${def.agg.avgSpeed.toFixed(1)} | \`${best.sch.shortLabel}\` | **${best.agg.finalAggregate.toFixed(1)}** |`,
  );
}
lines.push('');

const outPath = resolve(process.cwd(), 'docs/PHASE2_SOC_BENCHMARK_SUMMARY.md');
writeFileSync(outPath, lines.join('\n'), 'utf8');
console.log(`Wrote Phase 2 summary (${allRuns.length} runs in ${elapsedSec}s) to ${outPath}`);

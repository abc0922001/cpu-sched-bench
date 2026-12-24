import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PHASE1_SCHEDULERS } from '../src/schedulers/index';
import { computeCrossScenarioAggregate, scoreSimulation } from '../src/scoring/formula';
import { computeWorkRatePerMs } from '../src/sim/dvfs';
import { SimulationEngine } from '../src/sim/engine';
import { computeCoreLeakageMw } from '../src/sim/thermal';
import type { BenchmarkRunSummary } from '../src/sim/types';
import { PHASE1_SOCS } from '../src/socs/registry';
import { generateWorkload } from '../src/workloads/generator';
import { WORKLOAD_TIERS } from '../src/workloads/suites';

function pearson(xs: readonly number[], ys: readonly number[]): number {
  const n = xs.length;
  if (n < 2) return 0;
  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i]! - meanX;
    const dy = ys[i]! - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  const den = Math.sqrt(denX * denY);
  return den < 1e-12 ? 0 : num / den;
}

const seed = 'dev-01';
const allRuns: BenchmarkRunSummary[] = [];

for (const soc of PHASE1_SOCS) {
  for (const sch of PHASE1_SCHEDULERS) {
    for (const tier of WORKLOAD_TIERS) {
      const workload = generateWorkload({ tier: tier.id, seed });
      const engine = new SimulationEngine({
        soc,
        scheduler: sch,
        workload,
        observationMode: 'blind',
        coolingStrength: 50,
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
        simVersion: '0.1.5-phase1.5',
        metrics,
        score,
      });
    }
  }
}

const lines: string[] = [];
lines.push('# `cpu-sched-bench` Phase 1.5 校準報告（72 組基準跑分）');
lines.push('');
lines.push(`> 產生時間：\`${new Date().toISOString().slice(0, 10)}\` · Seed：\`${seed}\` · 視角：\`blind\` · 散熱：\`50%\`（標稱被動散熱）· 模擬時長：\`30,000 ms\``);
lines.push('> 狀態：**Phase 1.5 去重與 SOCPK 校準閘門（暫停待確認，尚未進入 Phase 2）**');
lines.push('> 掉幀曲線決議：正式採用 **方案 A**；方案 B 僅保留作為報告對照欄位。');
lines.push('');

// 1. SOCPK 去底噪換算與 25°C / 65°C 全核 OPP 掃描表
lines.push('## 1. SOCPK Geekbench 6 主板功耗去底噪換算與 `25°C / 65°C` 全核 OPP 掃描表');
lines.push('');
lines.push('> 參考來源：`SOCPK`（`socpk.com`）Geekbench 6 多核能效曲線圖表數位化讀點（拆機假電池量測主板功耗，已去螢幕功耗；原圖列入 `.gitignore` 未 commit 進 repo）。');
lines.push('> **去底噪假設**：扣除主板非 CPU 底噪（PMIC / RAM / 待機漏電）—— `Tensor G5` 與 `Snapdragon 8s Gen 3` 採 `0.35 W`；`Apple A20 Pro` 因最低測點僅 `0.52 W`，保守採 `0.30 W`。');
lines.push('');
lines.push('| SoC | SOCPK 原始曲線／測點 (W / GB6) | 去底噪估算 CPU 峰點 | 調整前 25°C 全核峰值 | 調整後 25°C 全核峰值 | 調整後 65°C 全核峰值 |');
lines.push('| :--- | :--- | ---: | ---: | ---: | ---: |');
lines.push('| Google Tensor G5 | 曲線 `1.41W (2,471)` → `5.00W (5,653)` → `9.00W (6,698)` | `~8.65 W` | 14.28 W | **8.66 W**（對齊） | 9.34 W |');
lines.push('| Snapdragon 8s Gen 3 | 曲線 `2.26W (2,495)` → `5.00W (4,637)` → `7.73W (5,613)` | `~7.38 W` | 10.95 W | **7.42 W**（對齊） | 8.21 W |');
lines.push('| Apple A20 Pro | 3 測點 `0.52W (1,660)`、`2.18W (5,007)`、`13.50W (13,021)` | `~13.20 W` | 12.45 W | **13.24 W**（對齊） | 13.64 W |');
lines.push('');

for (const soc of PHASE1_SOCS) {
  lines.push(`### ${soc.name} — 全核 OPP 掃描（25°C vs 65°C）`);
  lines.push('');
  lines.push('| 頻階比例 | 全核理論算力 (wu/ms) | 25°C 動態 (W) | 25°C 漏電 (W) | 25°C 總功耗 (W) | 65°C 漏電 (W) | 65°C 總功耗 (W) |');
  lines.push('| ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  const steps = 6;
  for (let s = 0; s < steps; s += 1) {
    const ratio = s / (steps - 1);
    let dyn = 0;
    let leak25 = 0;
    let leak65 = 0;
    let rate = 0;
    for (const cl of soc.clusters) {
      const idx = Math.round(ratio * (cl.opps.length - 1));
      const opp = cl.opps[idx]!;
      const nom = cl.opps[Math.floor(cl.opps.length * 0.65)] ?? cl.opps[cl.opps.length - 1]!;
      dyn += cl.coreCount * opp.dynamicPowerMw;
      leak25 +=
        cl.coreCount *
        computeCoreLeakageMw(cl.leakageBaseMw, opp.voltageMv, nom.voltageMv, 25, soc.thermal.leakageBetaPerK);
      leak65 +=
        cl.coreCount *
        computeCoreLeakageMw(cl.leakageBaseMw, opp.voltageMv, nom.voltageMv, 65, soc.thermal.leakageBetaPerK);
      rate += cl.coreCount * computeWorkRatePerMs(cl, opp);
    }
    lines.push(
      `| ${(ratio * 100).toFixed(0)}% | ${rate.toFixed(2)} | ${(dyn / 1000).toFixed(2)} | ${(leak25 / 1000).toFixed(2)} | ${((dyn + leak25) / 1000).toFixed(2)} | ${(leak65 / 1000).toFixed(2)} | ${((dyn + leak65) / 1000).toFixed(2)} |`,
    );
  }
  lines.push('');
}

// 2. 跨四級場景彙總分排名
lines.push('## 2. 跨四級場景彙總分排名（各 SoC 獨立比較，方案 A 正式 vs 方案 B 對照）');
lines.push('');

for (const soc of PHASE1_SOCS) {
  lines.push(`### ${soc.name}`);
  lines.push('');
  lines.push('| 調度器 | 流暢 /35 | 溫控 /30 | 省電 /20 | 速度 /15 | 未阻尼總分 | 阻尼係數 | 方案 A 總分 | 方案 B 對照 |');
  lines.push('| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');

  const aggRows = PHASE1_SCHEDULERS.map((sch) => {
    const runs = allRuns.filter((r) => r.socId === soc.id && r.schedulerId === sch.id);
    const agg = computeCrossScenarioAggregate(runs.map((r) => r.score));
    return { sch, agg };
  }).sort((a, b) => b.agg.finalAggregate - a.agg.finalAggregate);

  for (const { sch, agg } of aggRows) {
    lines.push(
      `| ${sch.name} | ${agg.avgFluency.toFixed(1)} | ${agg.avgThermal.toFixed(1)} | ${agg.avgEfficiency.toFixed(1)} | ${agg.avgSpeed.toFixed(1)} | ${agg.rawAggregate.toFixed(1)} | ${agg.dampingMultiplier.toFixed(3)} | **${agg.finalAggregate.toFixed(1)}** | ${agg.finalAggregateOptionB.toFixed(1)} |`,
    );
  }
  lines.push('');
}

// 3. 四級負載分開明細表（含原始指標）
lines.push('## 3. 四級負載分開原始指標與分數明細（各 18 組）');
lines.push('');

for (const tierMeta of WORKLOAD_TIERS) {
  lines.push(`### ${tierMeta.label}`);
  lines.push('');
  lines.push('| SoC | 調度器 | A總分 | B對照 | 流暢 (j+p) | 覆蓋率 | 溫控 (e+t) | 省電 | 速度 (b/r) | 掉幀率 | 峰值Core | 峰值Skin | 輕/重降頻 | 切換/斜率 | 平均功耗 |');
  lines.push('| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  const tierRuns = allRuns.filter((r) => r.workloadTier === tierMeta.id);
  for (const r of tierRuns) {
    const sc = r.score;
    const m = r.metrics;
    lines.push(
      `| ${r.socId} | ${r.schedulerId} | ${sc.total.toFixed(1)} | ${sc.totalOptionB.toFixed(1)} | ${sc.fluency.toFixed(1)} (${sc.fluencyJank.toFixed(1)}+${sc.fluencyPacing.toFixed(1)}) | ${(sc.pacingCoverageRatio * 100).toFixed(0)}% | ${sc.thermal.toFixed(1)} (${sc.thermalExcursion.toFixed(1)}+${sc.thermalThrottle.toFixed(1)}) | ${sc.efficiency.toFixed(1)} | ${sc.speed.toFixed(1)} (${sc.burstP90Ms.toFixed(1)}ms/${sc.burstRatio.toFixed(2)}x) | ${(sc.dropRate * 100).toFixed(2)}% | ${m.peakTCoreC.toFixed(1)}°C | ${m.peakTSkinC.toFixed(1)}°C | ${(m.throttleTicksRatio * 100).toFixed(0)}%/${(m.severeThrottleTicksRatio * 100).toFixed(0)}% | ${m.throttleToggleCount}/${m.throttleSlewPerSec.toFixed(3)} | ${(m.avgPowerMw / 1000).toFixed(2)}W |`,
    );
  }
  lines.push('');
}

// 4. Pearson 相關係數矩陣（含調整前基準對照）
const subMetrics: { label: string; values: number[] }[] = [
  { label: 'fluencyJank', values: allRuns.map((r) => r.score.fluencyJank) },
  { label: 'fluencyPacing', values: allRuns.map((r) => r.score.fluencyPacing) },
  { label: 'thermalExc', values: allRuns.map((r) => r.score.thermalExcursion) },
  { label: 'thermalThrot', values: allRuns.map((r) => r.score.thermalThrottle) },
  { label: 'effEnergyWork', values: allRuns.map((r) => r.score.efficiencyEnergyPerWork) },
  { label: 'effIdleWaste', values: allRuns.map((r) => r.score.efficiencyIdleWaste) },
  { label: 'speedBurst', values: allRuns.map((r) => r.score.speedBurstLatency) },
  { label: 'speedBgTput', values: allRuns.map((r) => r.score.speedBgThroughput) },
];

lines.push('## 4. 子指標 Pearson 相關係數矩陣（n = 72）');
lines.push('');
lines.push('| 子指標 | ' + subMetrics.map((m) => m.label).join(' | ') + ' |');
lines.push('| :--- | ' + subMetrics.map(() => '---:').join(' | ') + ' |');
for (const a of subMetrics) {
  const row = subMetrics.map((b) => pearson(a.values, b.values).toFixed(2));
  lines.push(`| ${a.label} | ${row.join(' | ')} |`);
}
lines.push('');

const rJankPacing = pearson(subMetrics[0]!.values, subMetrics[1]!.values);
const rExcThrot = pearson(subMetrics[2]!.values, subMetrics[3]!.values);
const rJankBurst = pearson(subMetrics[0]!.values, subMetrics[6]!.values);

lines.push('### 去重前後 Pearson r 對照（基準 `852c754` vs Phase 1.5）');
lines.push('');
lines.push('| 子指標對 | Phase 1 基準 (`852c754`) | Phase 1.5 調整後 | 變化說明 |');
lines.push('| :--- | ---: | ---: | :--- |');
lines.push(`| \`thermalExc\` vs \`thermalThrot\` | 0.95 | **${rExcThrot.toFixed(2)}** | 改以重度降頻佔比 (\`< 0.72\`) + 降頻斜率與切換次數衡量 |`);
lines.push(`| \`fluencyJank\` vs \`fluencyPacing\` | 0.78 | **${rJankPacing.toFixed(2)}** | 僅對未掉幀幀對計 \`MAD(Δft)\` 並乘覆蓋率（防止掉幀洗分） |`);
lines.push(`| \`fluencyJank\` vs \`speedBurst\` | 0.79 | **${rJankBurst.toFixed(2)}** | \`S_burst_lat\` 改相對該 SoC 理論單核基準時間正規化 |`);
lines.push('');

// 5. A20 Pro 高分區擁擠與 T_core 未達軟降頻線原因分析
const heavyExtremePerf = allRuns.filter(
  (r) =>
    r.schedulerId === 'performance' &&
    (r.workloadTier === 'heavy' || r.workloadTier === 'extreme'),
);
const maxSkinPerf = Math.max(...heavyExtremePerf.map((r) => r.metrics.peakTSkinC));
const maxCorePerf = Math.max(...heavyExtremePerf.map((r) => r.metrics.peakTCoreC));
const maxThrotPerf = Math.max(...heavyExtremePerf.map((r) => r.metrics.throttleTicksRatio));

lines.push('## 5. 物理分析：為何 `T_core` 未跨過 `76°C` / `80°C` 與高分區擁擠建議');
lines.push('');
lines.push(`- **目前 \`Performance\` 在 \`heavy\`/\`extreme\` 峰值（SOCPK 功耗校準後）**：裸晶最高 \`${maxCorePerf.toFixed(1)}°C\`、局部均熱板 \`T_skin\` 最高 \`${maxSkinPerf.toFixed(1)}°C\`、最大降頻佔比 \`${(maxThrotPerf * 100).toFixed(1)}%\`。`);
lines.push('- **為何 `heavy`/`extreme` 下 `T_core` 幾乎不跨過 `76°C`（Tensor G5）或 `80°C`（A20 Pro）？**');
lines.push('  1. **熱瓶頸先撞 `T_skin` 而非 `T_core`**：依現行二階 RC 熱阻設定，`R_cs = 2.1–2.9 K/W`，當 CPU 平均功耗為 `6–8 W` 時，穩態溫差 `T_core - T_skin = P × R_cs` 僅 `13–23°C`。因此在 `T_skin` 剛升到 `40–44°C` 觸發機身軟降頻並壓低功耗後，`T_core` 最多僅 `55–68°C`，不會觸及 `76–80°C` 裸晶軟降頻線。');
lines.push('  2. **SOCPK 校準下修功耗後溫升更真實但更柔和**：`Tensor G5`（14.28W → 8.66W）與 `8s Gen 3`（10.95W → 7.42W）修正掉原先虛高的峰值後，30 秒內的均熱板溫升速率自然更貼近真實手機。');
lines.push('- **A20 Pro 與 `Balanced` 高分區擁擠的原因**：');
lines.push('  1. A20 Pro 具極高單核 IPC (`1.38`) 與低 `R_cs` (`2.1 K/W`)，加上 `heavy`/`extreme` 前景負載量級是針對三顆共用，使 `Pixel*`、`Balanced`、`Clutch*` 在 A20 Pro 上皆可接近零掉幀且不降頻，只剩省電 1–2 分之差。');
lines.push('  2. `Balanced` 在 Phase 1 已具備不錯的 `ewmaUtil` 比例調頻與熱微修剪，接近風格策略的水準。');
lines.push('- **拉開高分區鑑別度的調整建議（暫未套用、不寫死硬性鎖分）**：');
lines.push('  1. **區分「雙層／旗艦」與「中階」負載，或提高 `extreme` 壓測幅度**：使 `Balanced` 與優化策略在高負載瞬態與熱平衡處產生更明顯差距（例如增加脈衝尖峰與週期性突發併發，檢驗預測速度而非單靠平均 `ewmaUtil`）。');
lines.push('  2. **適度調大 `R_cs`（或新增局部熱點節點／調整 `T_core` 軟降頻線）**：若希望在 30 秒內同時觀察到 `T_core` 先觸發的瞬態熱降頻，可將 `R_cs` 提高約 1.4×–1.8× 反映 SoC Die 熱點局部熱阻。');
lines.push('  3. **收緊省電評分斜率與 `PowerSave` 流暢阻尼膝點**：若希望 `PowerSave` 總分進一步壓在 40 以下（特別是在 A20 Pro），可微調 `tauFluency`（如 `0.55 → 0.65`）並拉大 `energyScore01` 指數斜率。');
lines.push('- **Fontsource 子集查證註記**：`@fontsource-variable/google-sans-flex` 與 `@fontsource-variable/stix-two-text` 無獨立 `latin` CSS 入口（僅 `wght.css`），故維持現狀並交由瀏覽器依 `unicode-range` 按需下載；`intel-one-mono` 已僅匯入 `latin-400.css` 與 `latin-500.css`。');
lines.push('');

const outPath = resolve(process.cwd(), 'docs/PHASE1_CALIBRATION_REPORT.md');
writeFileSync(outPath, lines.join('\n'), 'utf8');
console.log(`Wrote Phase 1.5 calibration report (${allRuns.length} runs) to ${outPath}`);

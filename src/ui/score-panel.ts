import { computeCrossScenarioAggregate } from '../scoring/formula';
import type { BenchmarkRunSummary } from '../sim/types';
import { escapeHtml } from './arena-phase2';

function eligibilityBadge(eligible: boolean): string {
  return eligible
    ? '<span class="badge badge-ok">● 正式有效</span>'
    : '<span class="badge badge-drop">▲ 沙盒（排除）</span>';
}

export function renderScoreTableBody(
  summaries: readonly BenchmarkRunSummary[],
): string {
  if (summaries.length === 0) {
    return `
      <tr>
        <td colspan="10">尚未執行跑分。點擊「執行四級基準跑分」或等待目前模擬結束。</td>
      </tr>
    `;
  }

  const rows = summaries
    .map((s) => {
      const sc = s.score;
      return `
        <tr>
          <th scope="row">${escapeHtml(s.workloadTier.toUpperCase())} <span class="mono">(${escapeHtml(s.seed)})</span></th>
          <td class="num-cell" data-label="總分">${sc.total.toFixed(1)}</td>
          <td class="num-cell" data-label="流暢 /35">${sc.fluency.toFixed(1)}</td>
          <td class="num-cell" data-label="溫控 /30">${sc.thermal.toFixed(1)}</td>
          <td class="num-cell" data-label="省電 /20">${sc.efficiency.toFixed(1)}</td>
          <td class="num-cell" data-label="速度 /15">${sc.speed.toFixed(1)}</td>
          <td class="num-cell" data-label="掉幀率">${(sc.dropRate * 100).toFixed(2)}%</td>
          <td class="num-cell" data-label="峰值 Core/Skin">${s.metrics.peakTCoreC.toFixed(1)} / ${s.metrics.peakTSkinC.toFixed(1)}°C</td>
          <td class="num-cell" data-label="降頻佔比">${(s.metrics.throttleTicksRatio * 100).toFixed(1)}%</td>
          <td data-label="資格">${eligibilityBadge(sc.isOfficialEligible)}</td>
        </tr>
      `;
    })
    .join('');

  if (summaries.length < 4) {
    return rows;
  }

  const agg = computeCrossScenarioAggregate(summaries.map((s) => s.score));
  const allEligible = summaries.every((s) => s.score.isOfficialEligible);
  return `${rows}
    <tr class="summary-row">
      <th scope="row">跨四級彙總（阻尼 ×${agg.dampingMultiplier.toFixed(3)}）</th>
      <td class="num-cell" data-label="總分">${agg.finalAggregate.toFixed(1)}</td>
      <td class="num-cell" data-label="流暢 /35">${agg.avgFluency.toFixed(1)}</td>
      <td class="num-cell" data-label="溫控 /30">${agg.avgThermal.toFixed(1)}</td>
      <td class="num-cell" data-label="省電 /20">${agg.avgEfficiency.toFixed(1)}</td>
      <td class="num-cell" data-label="速度 /15">${agg.avgSpeed.toFixed(1)}</td>
      <td class="num-cell" data-label="未阻尼總分">raw ${agg.rawAggregate.toFixed(1)}</td>
      <td class="num-cell" data-label="方案 B 對照">B: ${agg.finalAggregateOptionB.toFixed(1)}</td>
      <td class="num-cell" data-label="正式狀態">—</td>
      <td data-label="資格">${eligibilityBadge(allEligible)}</td>
    </tr>
  `;
}

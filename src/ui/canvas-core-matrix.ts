import type { CoreTickSnapshot, SoCProfile } from '../sim/types';
import { readChartPalette, setupHiDpiCanvas } from './palette';

function kindShortLabel(kind: CoreTickSnapshot['activeTaskKind']): string {
  switch (kind) {
    case 'ui_frame':
      return 'UI●';
    case 'render_frame':
      return 'RT◆';
    case 'interactive_burst':
      return 'INT';
    case 'io_worker':
      return 'I/O';
    case 'bg_compute':
      return 'BG';
    default:
      return 'IDLE';
  }
}

export function drawCoreMatrixChart(
  canvas: HTMLCanvasElement,
  soc: SoCProfile,
  cores: readonly CoreTickSnapshot[],
): void {
  const rows = Math.max(4, cores.length || soc.clusters.reduce((s, c) => s + c.coreCount, 0));
  const rowH = 26;
  const logicalH = 38 + rows * rowH;
  const setup = setupHiDpiCanvas(canvas, logicalH);
  if (!setup) return;
  const { ctx, width, height } = setup;
  const pal = readChartPalette();

  ctx.fillStyle = pal.bgElevated;
  ctx.fillRect(0, 0, width, height);

  ctx.font = '11px "Intel One Mono", monospace';
  ctx.fillStyle = pal.textSecondary;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText('核心 / 叢集', 10, 14);
  ctx.fillText('負載率 (0–100%)', 132, 14);
  ctx.textAlign = 'right';
  ctx.fillText('時脈 / 上限  任務', width - 10, 14);

  ctx.strokeStyle = pal.hairlineDeco;
  ctx.beginPath();
  ctx.moveTo(8, 26);
  ctx.lineTo(width - 8, 26);
  ctx.stroke();

  const barX = 132;
  const rightMetaW = 148;
  const barW = Math.max(60, width - barX - rightMetaW - 12);

  if (cores.length === 0) {
    ctx.fillStyle = pal.textSecondary;
    ctx.textAlign = 'center';
    ctx.fillText('等待模擬啟動核心遙測…', width / 2, height / 2 + 6);
    return;
  }

  for (let i = 0; i < cores.length; i += 1) {
    const c = cores[i]!;
    const cy = 32 + i * rowH;
    const centerY = cy + rowH / 2 - 2;

    // 叢集標籤
    ctx.fillStyle = pal.textPrimary;
    ctx.textAlign = 'left';
    const tierTag = c.tier.toUpperCase().slice(0, 3);
    ctx.fillText(`C${c.coreId} ${tierTag}${c.migrated ? ' ⇄' : ''}`, 10, centerY);

    // 負載背景軌
    ctx.fillStyle = pal.bgInset;
    ctx.fillRect(barX, cy + 4, barW, 14);
    ctx.strokeStyle = pal.hairlineDeco;
    ctx.lineWidth = 1;
    ctx.strokeRect(barX, cy + 4, barW, 14);

    // 負載條顏色（依任務類型區分，同時右側有明確文字標籤）
    const fillW = Math.round(barW * Math.max(0, Math.min(1, c.utilization)));
    if (fillW > 0) {
      if (c.activeTaskKind === 'ui_frame' || c.activeTaskKind === 'render_frame') {
        ctx.fillStyle = pal.stateOk;
      } else if (c.activeTaskKind === 'interactive_burst' || c.activeTaskKind === 'io_worker') {
        ctx.fillStyle = pal.stateDrop;
      } else {
        ctx.fillStyle = pal.hairlineUi;
      }
      ctx.fillRect(barX, cy + 4, fillW, 14);
    }

    // 頻率與任務標籤
    const ghz = (c.freqMhz / 1000).toFixed(2);
    const maxGhz = (c.maxAllowedFreqMhz / 1000).toFixed(2);
    ctx.fillStyle = pal.textPrimary;
    ctx.textAlign = 'right';
    ctx.fillText(`${ghz}/${maxGhz}G  ${kindShortLabel(c.activeTaskKind)}`, width - 10, centerY);
  }
}

import { VSYNC_PERIOD_MS, type FrameRecord } from '../sim/types';
import { createHatchPattern, readChartPalette, setupHiDpiCanvas } from './palette';

export function drawEcgChart(
  canvas: HTMLCanvasElement,
  frames: readonly FrameRecord[],
): void {
  const setup = setupHiDpiCanvas(canvas, 210);
  if (!setup) return;
  const { ctx, width, height } = setup;
  const pal = readChartPalette();

  ctx.fillStyle = pal.bgElevated;
  ctx.fillRect(0, 0, width, height);

  const padL = 48;
  const padR = 14;
  const padT = 22;
  const padB = 26;
  const plotW = Math.max(10, width - padL - padR);
  const plotH = Math.max(10, height - padT - padB);

  const visibleCount = Math.min(240, Math.max(120, Math.floor(plotW / 4)));
  const slice = frames.length > visibleCount ? frames.slice(frames.length - visibleCount) : frames;

  let peak = 20;
  for (let i = 0; i < slice.length; i += 1) {
    if (slice[i]!.frameTimeMs > peak) peak = slice[i]!.frameTimeMs;
  }
  const yMax = Math.min(40, Math.max(18, Math.ceil(peak / 5) * 5));
  const yOf = (ms: number): number => padT + plotH - (Math.min(ms, yMax) / yMax) * plotH;

  // 水平參考格線
  ctx.strokeStyle = pal.hairlineDeco;
  ctx.lineWidth = 1;
  ctx.font = '11px "Intel One Mono", monospace';
  ctx.fillStyle = pal.textSecondary;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';

  const ticks = [0, 8.33, 16.67, yMax].filter((v, idx, arr) => v <= yMax && arr.indexOf(v) === idx);
  for (const val of ticks) {
    const y = yOf(val);
    ctx.beginPath();
    if (Math.abs(val - 8.33) < 0.05) {
      ctx.strokeStyle = pal.textPrimary;
      ctx.setLineDash([5, 4]);
    } else if (Math.abs(val - 16.67) < 0.05) {
      ctx.strokeStyle = pal.stateJank;
      ctx.setLineDash([3, 3]);
    } else {
      ctx.strokeStyle = pal.hairlineDeco;
      ctx.setLineDash([]);
    }
    ctx.moveTo(padL, y);
    ctx.lineTo(width - padR, y);
    ctx.stroke();
    ctx.fillText(val === 8.33 ? '8.33' : val === 16.67 ? '16.7' : `${val}`, padL - 6, y);
  }
  ctx.setLineDash([]);

  // 120fps 死線文字
  ctx.fillStyle = pal.textPrimary;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'bottom';
  ctx.fillText('120fps 死線 (8.33ms)', padL + 4, yOf(VSYNC_PERIOD_MS) - 2);

  if (slice.length === 0) {
    ctx.fillStyle = pal.textSecondary;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('尚未產生幀資料，請按下「開始模擬」', padL + plotW / 2, padT + plotH / 2);
    return;
  }

  const slotW = plotW / visibleCount;
  const barW = Math.max(2, slotW - 1);
  const dropPattern = createHatchPattern(ctx, pal.stateDrop, pal.bgElevated, false);
  const jankPattern = createHatchPattern(ctx, pal.stateJank, pal.bgElevated, true);
  const startOffset = visibleCount - slice.length;

  for (let i = 0; i < slice.length; i += 1) {
    const f = slice[i]!;
    const x = padL + (startOffset + i) * slotW;
    const yTop = yOf(f.frameTimeMs);
    const barH = Math.max(2, padT + plotH - yTop);

    if (f.status === 'ok') {
      ctx.fillStyle = pal.stateOk;
      ctx.fillRect(x, yTop, barW, barH);
    } else if (f.status === 'drop1') {
      ctx.fillStyle = dropPattern ?? pal.stateDrop;
      ctx.fillRect(x, yTop, barW, barH);
      ctx.strokeStyle = pal.stateDrop;
      ctx.lineWidth = 1;
      ctx.strokeRect(x, yTop, barW, barH);

      // 無論柱寬是否偏窄，皆在柱頂端繪製清晰實心三角 ▲
      const cx = x + barW / 2;
      const my = Math.max(padT + 6, yTop - 4);
      ctx.fillStyle = pal.stateDrop;
      ctx.beginPath();
      ctx.moveTo(cx, my - 5);
      ctx.lineTo(cx - 4, my + 2);
      ctx.lineTo(cx + 4, my + 2);
      ctx.closePath();
      ctx.fill();
    } else {
      ctx.fillStyle = jankPattern ?? pal.stateJank;
      ctx.fillRect(x, yTop, barW, barH);
      ctx.strokeStyle = pal.stateJank;
      ctx.lineWidth = 1.2;
      ctx.strokeRect(x, yTop, barW, barH);

      // 嚴重卡頓頂端繪製清晰實心菱形 ◆
      const cx = x + barW / 2;
      const my = Math.max(padT + 6, yTop - 5);
      ctx.fillStyle = pal.stateJank;
      ctx.beginPath();
      ctx.moveTo(cx, my - 5);
      ctx.lineTo(cx + 4.5, my);
      ctx.lineTo(cx, my + 5);
      ctx.lineTo(cx - 4.5, my);
      ctx.closePath();
      ctx.fill();
    }
  }

  // X 軸簡潔說明
  ctx.fillStyle = pal.textSecondary;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'top';
  const lastFrame = slice[slice.length - 1]!;
  ctx.fillText(`最新 #${lastFrame.frameId} (${lastFrame.frameTimeMs.toFixed(2)} ms)`, width - padR, height - 18);
  ctx.textAlign = 'left';
  ctx.fillText(`ms`, 8, padT - 12);
}

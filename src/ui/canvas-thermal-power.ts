import type { SoCProfile } from '../sim/types';
import { readChartPalette, setupHiDpiCanvas } from './palette';

export interface ThermalPowerPoint {
  timeMs: number;
  tCoreC: number;
  tSkinC: number;
  totalPowerMw: number;
}

export function drawThermalPowerChart(
  canvas: HTMLCanvasElement,
  soc: SoCProfile,
  history: readonly ThermalPowerPoint[],
): void {
  const setup = setupHiDpiCanvas(canvas, 232);
  if (!setup) return;
  const { ctx, width, height } = setup;
  const pal = readChartPalette();

  ctx.fillStyle = pal.bgElevated;
  ctx.fillRect(0, 0, width, height);

  const padL = 44;
  const padR = 50;
  const padT = 18;
  const padB = 26;
  const plotW = Math.max(10, width - padL - padR);
  const plotH = Math.max(10, height - padT - padB);

  const tMin = 20;
  const tMax = 100;
  let maxPowerMw = 6000;
  for (const pt of history) {
    if (pt.totalPowerMw > maxPowerMw) maxPowerMw = pt.totalPowerMw;
  }
  const pMax = Math.ceil(maxPowerMw / 2000) * 2000;

  const yTemp = (c: number): number =>
    padT + plotH - ((Math.max(tMin, Math.min(tMax, c)) - tMin) / (tMax - tMin)) * plotH;
  const yPow = (mw: number): number =>
    padT + plotH - (Math.max(0, Math.min(pMax, mw)) / pMax) * plotH;

  // 水平參考線與左右軸標籤
  ctx.font = '11px "Intel One Mono", monospace';
  for (const tc of [25, 40, 60, 80, 95]) {
    const y = yTemp(tc);
    ctx.strokeStyle = pal.hairlineDeco;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(width - padR, y);
    ctx.stroke();

    ctx.fillStyle = pal.textSecondary;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText(`${tc}°`, padL - 6, y);
  }

  for (let i = 0; i <= 3; i += 1) {
    const mw = (pMax / 3) * i;
    const y = yPow(mw);
    ctx.fillStyle = pal.stateOk;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(`${(mw / 1000).toFixed(1)}W`, width - padR + 6, y);
  }

  // 軟降頻門檻參考線（繪製於背景，標籤移至獨立底色襯底框避免與 P_total 折線重疊）
  const drawThresholdTag = (y: number, text: string, accent: string): void => {
    ctx.font = '10.5px "Intel One Mono", monospace';
    const textW = ctx.measureText(text).width;
    const tagW = textW + 12;
    const tagH = 16;
    const tagX = width - padR - tagW - 4;
    const tagY = Math.max(padT + 2, Math.min(padT + plotH - tagH - 2, y - tagH - 2));
    ctx.fillStyle = pal.bgElevated;
    ctx.globalAlpha = 0.94;
    ctx.fillRect(tagX, tagY, tagW, tagH);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = pal.hairlineDeco;
    ctx.lineWidth = 1;
    ctx.strokeRect(tagX, tagY, tagW, tagH);
    ctx.fillStyle = accent;
    ctx.fillRect(tagX, tagY, 3, tagH);
    ctx.fillStyle = pal.textPrimary;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, tagX + 7, tagY + tagH / 2 + 0.5);
  };

  ctx.setLineDash([2, 3]);
  ctx.strokeStyle = pal.textSecondary;
  const yCoreSoft = yTemp(soc.thermal.tCoreSoftThrottleC);
  ctx.beginPath();
  ctx.moveTo(padL, yCoreSoft);
  ctx.lineTo(width - padR, yCoreSoft);
  ctx.stroke();
  const ySkinSoft = yTemp(soc.thermal.tSkinSoftThrottleC);
  ctx.beginPath();
  ctx.moveTo(padL, ySkinSoft);
  ctx.lineTo(width - padR, ySkinSoft);
  ctx.stroke();
  ctx.setLineDash([]);

  if (history.length < 2) {
    drawThresholdTag(yCoreSoft, `Core 軟降頻 ${soc.thermal.tCoreSoftThrottleC}°C`, pal.stateJank);
    drawThresholdTag(ySkinSoft, `Skin 軟降頻 ${soc.thermal.tSkinSoftThrottleC}°C`, pal.stateDrop);
    ctx.fillStyle = pal.textSecondary;
    ctx.font = '11px "Intel One Mono", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('等待熱力學與功耗樣本…', padL + plotW / 2, padT + plotH / 2);
    return;
  }

  const maxT = Math.max(1000, history[history.length - 1]!.timeMs);
  const xOf = (timeMs: number): number => padL + (timeMs / maxT) * plotW;

  // 1. 總功耗半透明填色與細線
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(xOf(history[0]!.timeMs), padT + plotH);
  for (const pt of history) {
    ctx.lineTo(xOf(pt.timeMs), yPow(pt.totalPowerMw));
  }
  ctx.lineTo(xOf(history[history.length - 1]!.timeMs), padT + plotH);
  ctx.closePath();
  ctx.globalAlpha = 0.16;
  ctx.fillStyle = pal.stateOk;
  ctx.fill();
  ctx.restore();

  ctx.beginPath();
  ctx.strokeStyle = pal.stateOk;
  ctx.lineWidth = 1.4;
  history.forEach((pt, idx) => {
    const x = xOf(pt.timeMs);
    const y = yPow(pt.totalPowerMw);
    if (idx === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();

  // 2. T_skin 長虛線
  ctx.beginPath();
  ctx.setLineDash([7, 4]);
  ctx.strokeStyle = pal.stateDrop;
  ctx.lineWidth = 2;
  history.forEach((pt, idx) => {
    const x = xOf(pt.timeMs);
    const y = yTemp(pt.tSkinC);
    if (idx === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();
  ctx.setLineDash([]);

  // 3. T_core 實線
  ctx.beginPath();
  ctx.strokeStyle = pal.stateJank;
  ctx.lineWidth = 2.2;
  history.forEach((pt, idx) => {
    const x = xOf(pt.timeMs);
    const y = yTemp(pt.tCoreC);
    if (idx === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();

  // 標籤最後繪製於最上層（含不透明襯底），絕不與 P_total / 溫度曲線重疊難以辨識
  drawThresholdTag(yCoreSoft, `Core 軟降頻 ${soc.thermal.tCoreSoftThrottleC}°C`, pal.stateJank);
  drawThresholdTag(ySkinSoft, `Skin 軟降頻 ${soc.thermal.tSkinSoftThrottleC}°C`, pal.stateDrop);

  // X 軸時間
  ctx.fillStyle = pal.textSecondary;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'top';
  ctx.fillText(`${(maxT / 1000).toFixed(1)} s`, width - padR, height - 18);
  ctx.textAlign = 'left';
  ctx.fillText('0.0 s', padL, height - 18);
}

// cpu-sched-bench general-cross-soc scheduler (pure ES2022, blind-mode safe)

const __TIERS_IPC = Object.freeze({
  prime: 1.35,
  big: 1.12,
  mid: 0.88,
  little: 0.58,
});

const __TIERS_EFF_BONUS = Object.freeze({
  little: 1.45,
  mid: 1.18,
  big: 0.96,
  prime: 0.78,
});

const __TIERS_SWEET_RATIO = Object.freeze({
  prime: 0.44,
  big: 0.48,
  mid: 0.54,
  little: 0.62,
});

const __TIERS_ECO_RATIO = Object.freeze({
  prime: 0.34,
  big: 0.38,
  mid: 0.42,
  little: 0.48,
});

const __state = {
  clusterProfiles: new Map(), // clusterId -> profile
  clustersByPerf: [],         // fastest first
  clustersByEff: [],          // most power-efficient first
  prevTimeMs: -1,
  initializedThermal: false,
  startTCore: 30,
  startTSkin: 25,
  prevTCore: 30,
  prevTSkin: 25,
  prevHeadroom: 1.0,
  emaDCore: 0,
  emaDSkin: 0,
  emaDHeadroom: 0,
  thermalPressure: 0,
  bgCapCurrent: 99,
  bgCapCooldownUntilMs: 0,
  lastClusterFreq: new Map(),
  downVoteCount: new Map(),
  lastFrameClusterId: null,
  lastFrameCoreId: null,
  lastFrameActiveMs: -100,
  frameCoreById: new Map(),
  frameInfoById: new Map(),
  taskTracker: new Map(),
  lastAssigned: new Map(),    // taskId -> { coreId, clusterId }
  estUiWork: 0,               // normalized work units (ms * ipc * GHz)
  estRenderWork: 0,
  frameWorkSeeded: false,
  frameMissStreak: 0,
  estFrameBudgetMs: 8.3333,
};

function __clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function __isPosNum(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function __sortedUniqueOpps(rawOpps) {
  if (!Array.isArray(rawOpps) || rawOpps.length === 0) return [];
  const nums = [];
  for (let i = 0; i < rawOpps.length; i++) {
    const item = rawOpps[i];
    const f = typeof item === 'number' ? item : item?.freqMhz;
    if (__isPosNum(f)) nums.push(f);
  }
  if (nums.length === 0) return [];
  nums.sort((a, b) => a - b);
  const out = [nums[0]];
  for (let i = 1; i < nums.length; i++) {
    if (nums[i] !== out[out.length - 1]) out.push(nums[i]);
  }
  return out;
}

function __nearestOpp(sortedOpps, targetMhz) {
  if (sortedOpps.length === 0) return 0;
  let best = sortedOpps[0];
  let bestDiff = Math.abs(best - targetMhz);
  for (let i = 1; i < sortedOpps.length; i++) {
    const d = Math.abs(sortedOpps[i] - targetMhz);
    if (d < bestDiff) {
      bestDiff = d;
      best = sortedOpps[i];
    }
  }
  return best;
}

function __ceilOpp(legalOpps, targetMhz) {
  for (let i = 0; i < legalOpps.length; i++) {
    if (legalOpps[i] >= targetMhz - 1e-6) return legalOpps[i];
  }
  return legalOpps[legalOpps.length - 1];
}

function __getLegalOpps(profile, maxAllowedMhz) {
  const opps = profile.sortedOpps;
  if (opps.length === 0) return [0];
  if (!__isPosNum(maxAllowedMhz)) return opps;
  const out = [];
  for (let i = 0; i < opps.length; i++) {
    if (opps[i] <= maxAllowedMhz + 1e-6) out.push(opps[i]);
  }
  return out.length > 0 ? out : [opps[0]];
}

function __resetRuntimeState() {
  __state.prevTimeMs = -1;
  __state.initializedThermal = false;
  __state.startTCore = 30;
  __state.startTSkin = 25;
  __state.prevTCore = 30;
  __state.prevTSkin = 25;
  __state.prevHeadroom = 1.0;
  __state.emaDCore = 0;
  __state.emaDSkin = 0;
  __state.emaDHeadroom = 0;
  __state.thermalPressure = 0;
  __state.bgCapCurrent = 99;
  __state.bgCapCooldownUntilMs = 0;
  __state.lastClusterFreq.clear();
  __state.downVoteCount.clear();
  __state.lastFrameClusterId = null;
  __state.lastFrameCoreId = null;
  __state.lastFrameActiveMs = -100;
  __state.frameCoreById.clear();
  __state.frameInfoById.clear();
  __state.taskTracker.clear();
  __state.lastAssigned.clear();
  __state.frameMissStreak = 0;
  __state.estFrameBudgetMs = 8.3333;
  __seedFrameWorkPrior();
}

function __inferPowerSweetOpp(rawCluster, sortedOpps, ipcEst, tier) {
  const minOpp = sortedOpps[0];
  const maxOpp = sortedOpps[sortedOpps.length - 1];

  // If soc.clusters exposes per-OPP power table, optimize perf/Watt directly
  if (Array.isArray(rawCluster?.opps) && rawCluster.opps.length > 0) {
    let bestFreq = null;
    let bestScore = -1;
    for (let i = 0; i < rawCluster.opps.length; i++) {
      const o = rawCluster.opps[i];
      const f = o?.freqMhz;
      const p = o?.powerMw ?? o?.power ?? o?.dynamicPower;
      if (__isPosNum(f) && __isPosNum(p)) {
        const eff = (f * ipcEst) / p;
        if (eff > bestScore) {
          bestScore = eff;
          bestFreq = f;
        }
      }
    }
    if (bestFreq !== null) return __nearestOpp(sortedOpps, bestFreq);
  }

  // If explicit V-f / dynamic-static coefficients exist
  const dyn = rawCluster?.dynamicPowerCoeff ?? rawCluster?.dynCoeff ?? rawCluster?.cDyn;
  const sta = rawCluster?.staticPowerMw ?? rawCluster?.leakagePowerMw ?? rawCluster?.pStatic;
  if (__isPosNum(dyn) && typeof sta === 'number' && Number.isFinite(sta) && sta >= 0) {
    let bestFreq = minOpp;
    let bestScore = -1;
    for (let i = 0; i < sortedOpps.length; i++) {
      const f = sortedOpps[i];
      const fGhz = f / 1000;
      // Approximate superlinear V(f)^2 * f ~= f^2.6 under CMOS scaling
      const p = sta + dyn * Math.pow(fGhz, 2.6);
      const eff = (fGhz * ipcEst) / Math.max(p, 1e-9);
      if (eff > bestScore) {
        bestScore = eff;
        bestFreq = f;
      }
    }
    return bestFreq;
  }

  const ratio = __TIERS_SWEET_RATIO[tier] ?? 0.52;
  return __nearestOpp(sortedOpps, maxOpp * ratio);
}

function __buildClusterProfiles(rawClusters) {
  __state.clusterProfiles.clear();
  __state.clustersByPerf = [];
  __state.clustersByEff = [];
  if (!Array.isArray(rawClusters) || rawClusters.length === 0) return;

  let globalMaxOpp = 1;
  const parsed = [];
  for (let i = 0; i < rawClusters.length; i++) {
    const rc = rawClusters[i];
    if (!rc) continue;
    const id = String(rc.id ?? rc.clusterId ?? `c${i}`);
    const sortedOpps = __sortedUniqueOpps(rc.oppsMhz ?? rc.opps);
    if (sortedOpps.length === 0) continue;
    const maxOpp = sortedOpps[sortedOpps.length - 1];
    if (maxOpp > globalMaxOpp) globalMaxOpp = maxOpp;
    const tier = typeof rc.tier === 'string' && __TIERS_IPC[rc.tier] ? rc.tier : 'mid';
    parsed.push({ rc, id, tier, sortedOpps, maxOpp });
  }

  for (let i = 0; i < parsed.length; i++) {
    const { rc, id, tier, sortedOpps, maxOpp } = parsed[i];
    const minOpp = sortedOpps[0];
    const explicitIpc =
      rc.ipc ?? rc.perfPerMhz ?? rc.ipcFactor ?? rc.relativeIpc ?? rc.perfScale ?? null;
    const freqScaleBias = 0.90 + 0.14 * (maxOpp / globalMaxOpp);
    const ipcEst = __isPosNum(explicitIpc)
      ? explicitIpc
      : (__TIERS_IPC[tier] ?? 0.88) * freqScaleBias;

    const sweetFreqMhz = __inferPowerSweetOpp(rc, sortedOpps, ipcEst, tier);
    const ecoFreqMhz = __nearestOpp(sortedOpps, maxOpp * (__TIERS_ECO_RATIO[tier] ?? 0.42));
    const midHighFreqMhz = __nearestOpp(sortedOpps, maxOpp * 0.76);
    const peakRate = ipcEst * (maxOpp / 1000);
    const sweetRate = ipcEst * (sweetFreqMhz / 1000);

    // Relative efficiency score (higher = preferred for background/low-power work)
    const explicitEff = rc.efficiency ?? rc.perfPerWatt ?? null;
    const effScore = __isPosNum(explicitEff)
      ? explicitEff
      : (__TIERS_EFF_BONUS[tier] ?? 1.0) * (globalMaxOpp / maxOpp);

    const coreCountHint = Array.isArray(rc.cores)
      ? rc.cores.length
      : Array.isArray(rc.coreIds)
        ? rc.coreIds.length
        : __isPosNum(rc.coreCount)
          ? rc.coreCount
          : 1;

    const profile = {
      id,
      tier,
      sortedOpps,
      minOpp,
      maxOpp,
      ipcEst,
      sweetFreqMhz,
      ecoFreqMhz: Math.min(ecoFreqMhz, sweetFreqMhz),
      midHighFreqMhz: Math.max(midHighFreqMhz, sweetFreqMhz),
      peakRate,
      sweetRate,
      effScore,
      coreCountHint,
    };

    __state.clusterProfiles.set(id, profile);
    __state.clustersByPerf.push(profile);
    __state.clustersByEff.push(profile);
  }

  __state.clustersByPerf.sort((a, b) => {
    if (Math.abs(b.peakRate - a.peakRate) > 1e-6) return b.peakRate - a.peakRate;
    if (b.maxOpp !== a.maxOpp) return b.maxOpp - a.maxOpp;
    return a.id.localeCompare(b.id);
  });

  __state.clustersByEff.sort((a, b) => {
    if (Math.abs(b.effScore - a.effScore) > 1e-6) return b.effScore - a.effScore;
    if (a.maxOpp !== b.maxOpp) return a.maxOpp - b.maxOpp;
    return a.id.localeCompare(b.id);
  });
}

function __seedFrameWorkPrior() {
  const byPerf = __state.clustersByPerf;
  if (byPerf.length === 0) {
    __state.estUiWork = 2.0;
    __state.estRenderWork = 2.3;
    __state.frameWorkSeeded = false;
    return;
  }
  const ref = byPerf.length >= 2 && byPerf[1].tier !== 'little' ? byPerf[1] : byPerf[0];
  __state.estUiWork = ref.sweetRate * 2.1;
  __state.estRenderWork = ref.sweetRate * 2.4;
  __state.frameWorkSeeded = true;
}

function reset(soc) {
  __buildClusterProfiles(soc?.clusters);
  __resetRuntimeState();
}

function __ensureProfilesFromObs(obs) {
  const obsClusters = obs.clusters;
  if (!Array.isArray(obsClusters)) return;
  let needRebuild = __state.clusterProfiles.size === 0;
  if (!needRebuild) {
    for (let i = 0; i < obsClusters.length; i++) {
      if (!__state.clusterProfiles.has(String(obsClusters[i].id))) {
        needRebuild = true;
        break;
      }
    }
  }
  if (needRebuild) {
    __buildClusterProfiles(obsClusters);
    if (!__state.frameWorkSeeded) __seedFrameWorkPrior();
  }
}

function __updateThermalState(obs, dt) {
  const th = obs.thermal;
  const headroom = __clamp(th?.thermalHeadroom ?? 1.0, 0, 1);
  const capRatio = __clamp(th?.thermalCapRatio ?? 1.0, 0, 1);
  const tCore = typeof th?.tCoreC === 'number' && Number.isFinite(th.tCoreC) ? th.tCoreC : 30;
  const tSkin = typeof th?.tSkinC === 'number' && Number.isFinite(th.tSkinC) ? th.tSkinC : 25;

  if (!__state.initializedThermal) {
    __state.initializedThermal = true;
    __state.startTCore = tCore;
    __state.startTSkin = tSkin;
    __state.prevTCore = tCore;
    __state.prevTSkin = tSkin;
    __state.prevHeadroom = headroom;
    __state.emaDCore = 0;
    __state.emaDSkin = 0;
    __state.emaDHeadroom = 0;
    __state.thermalPressure = 1 - headroom;
    return headroom;
  }

  const dCore = __clamp((tCore - __state.prevTCore) / dt, -1.5, 1.5);
  const dSkin = __clamp((tSkin - __state.prevTSkin) / dt, -0.1, 0.1);
  const dHeadroom = __clamp((headroom - __state.prevHeadroom) / dt, -0.05, 0.05);

  const aFast = 1 - Math.exp(-dt / 10);
  const aSlow = 1 - Math.exp(-dt / 45);
  __state.emaDCore += (dCore - __state.emaDCore) * aFast;
  __state.emaDHeadroom += (dHeadroom - __state.emaDHeadroom) * aFast;
  __state.emaDSkin += (dSkin - __state.emaDSkin) * aSlow;

  __state.prevTCore = tCore;
  __state.prevTSkin = tSkin;
  __state.prevHeadroom = headroom;

  // Lookahead against fast junction pulse waves + slow skin buildup (ambient-invariant)
  const lookaheadWeight = headroom < 0.80 ? 48 : 22;
  const projHeadroom = __clamp(
    headroom + Math.min(0, __state.emaDHeadroom) * lookaheadWeight - Math.max(0, __state.emaDCore - 0.12) * 0.22,
    0,
    1
  );
  const skinRise = Math.max(0, tSkin - __state.startTSkin);
  const pSkinTrend = __clamp(
    Math.max(0, __state.emaDSkin * 16) + Math.max(0, (skinRise - 9) * 0.025),
    0,
    0.32
  );
  const pInstant = 1 - headroom;
  const pProj = 1 - projHeadroom;
  const pCap = __clamp((1 - capRatio) * 1.45, 0, 1);

  const rawPressure = __clamp(
    Math.max(pInstant * 0.88, pProj * 0.94, pCap) + pSkinTrend * 0.25,
    0,
    1
  );

  // Asymmetric smoothing: react swiftly to spikes, recover smoothly to stop oscillation
  const alpha = rawPressure > __state.thermalPressure ? 0.28 : 0.055;
  __state.thermalPressure += (rawPressure - __state.thermalPressure) * alpha;
  return headroom;
}

function __updateTaskAndFrameTracking(obs, obsClusterById) {
  const seenTaskIds = new Set();
  const activeFrameKeys = new Set();
  const tasks = obs.tasks;

  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    seenTaskIds.add(t.id);
    const isCrit = Boolean(t.isFrameCritical || t.kind === 'ui_frame' || t.kind === 'render_frame');
    const prevRec = __state.taskTracker.get(t.id);

    if (!prevRec) {
      const refProfile = __state.clustersByPerf[0];
      const initSpeed = refProfile ? refProfile.sweetRate : 1.0;
      const rec = {
        id: t.id,
        kind: t.kind,
        isCrit,
        frameId: t.frameId,
        deadlineMs: t.deadlineMs,
        arrivalMs: t.arrivalMs,
        lastRuntimeMs: t.runtimeMs,
        accWork: Math.max(0, t.runtimeMs) * initSpeed,
      };
      __state.taskTracker.set(t.id, rec);
    } else {
      const dRun = Math.max(0, t.runtimeMs - prevRec.lastRuntimeMs);
      if (dRun > 0) {
        const lastAssign = __state.lastAssigned.get(t.id);
        const clusterId = lastAssign?.clusterId ?? null;
        const prof = clusterId !== null ? __state.clusterProfiles.get(clusterId) : null;
        const obsC = clusterId !== null ? obsClusterById.get(clusterId) : null;
        const freq = __isPosNum(obsC?.currentFreqMhz)
          ? obsC.currentFreqMhz
          : (__state.lastClusterFreq.get(clusterId) ?? prof?.sweetFreqMhz ?? 1000);
        const speed = prof ? prof.ipcEst * (freq / 1000) : 1.0;
        prevRec.accWork += dRun * speed;
      }
      prevRec.lastRuntimeMs = t.runtimeMs;
      prevRec.deadlineMs = t.deadlineMs;
    }

    if (isCrit) {
      const fKey = t.frameId !== null ? `f:${t.frameId}` : `t:${t.id}`;
      activeFrameKeys.add(fKey);
      let fi = __state.frameInfoById.get(fKey);
      if (!fi) {
        const deadline =
          t.deadlineMs !== null && Number.isFinite(t.deadlineMs)
            ? t.deadlineMs
            : t.arrivalMs + __state.estFrameBudgetMs;
        fi = {
          key: fKey,
          frameId: t.frameId,
          arrivalMs: t.arrivalMs,
          deadlineMs: deadline,
          lastSeenMs: obs.timeMs,
          hasActiveUi: false,
          hasActiveRender: false,
        };
        __state.frameInfoById.set(fKey, fi);
        if (deadline - t.arrivalMs >= 4 && deadline - t.arrivalMs <= 34) {
          __state.estFrameBudgetMs += ((deadline - t.arrivalMs) - __state.estFrameBudgetMs) * 0.15;
        }
      }
      fi.lastSeenMs = obs.timeMs;
      if (t.deadlineMs !== null && Number.isFinite(t.deadlineMs)) fi.deadlineMs = t.deadlineMs;
      fi.hasActiveUi = fi.hasActiveUi || t.kind === 'ui_frame';
      fi.hasActiveRender = fi.hasActiveRender || t.kind === 'render_frame';
    }
  }

  // Finalize finished tasks and update normalized frame-work EMAs
  for (const [tid, rec] of __state.taskTracker.entries()) {
    if (!seenTaskIds.has(tid)) {
      if (rec.isCrit && rec.accWork > 0.05) {
        const clampedWork = __clamp(rec.accWork, 0.25, 80);
        if (rec.kind === 'ui_frame') {
          const a = clampedWork > __state.estUiWork ? 0.42 : 0.14;
          __state.estUiWork += (clampedWork - __state.estUiWork) * a;
        } else if (rec.kind === 'render_frame') {
          const a = clampedWork > __state.estRenderWork ? 0.42 : 0.14;
          __state.estRenderWork += (clampedWork - __state.estRenderWork) * a;
        }
      }
      __state.taskTracker.delete(tid);
      __state.lastAssigned.delete(tid);
    }
  }

  // Check completed frames for jank streak tracking
  for (const [fKey, fi] of __state.frameInfoById.entries()) {
    if (!activeFrameKeys.has(fKey)) {
      const doneAt = (__state.prevTimeMs >= 0 ? __state.prevTimeMs : obs.timeMs) + (obs.tickMs || 1);
      if (doneAt > fi.deadlineMs + 0.05) {
        __state.frameMissStreak = Math.min(4, __state.frameMissStreak + 1);
      } else {
        __state.frameMissStreak = Math.max(0, __state.frameMissStreak - 0.5);
      }
      if (obs.timeMs - fi.lastSeenMs > 25) {
        __state.frameInfoById.delete(fKey);
      } else {
        fi.hasActiveUi = false;
        fi.hasActiveRender = false;
      }
    }
  }

  // Keep affinity map bounded
  if (__state.frameCoreById.size > 48) {
    const firstKey = __state.frameCoreById.keys().next().value;
    __state.frameCoreById.delete(firstKey);
  }
}

function __computeBgCap(totalCores, headroom, timeMs) {
  const p = __state.thermalPressure;
  let desired;
  if (headroom < 0.10 || p >= 0.88) {
    desired = 0;
  } else if (p >= 0.75) {
    desired = headroom < 0.16 && __state.emaDCore > 0.05 ? 0 : 1;
  } else if (p >= 0.58) {
    desired = Math.max(1, Math.floor(totalCores * 0.30));
  } else if (p >= 0.42) {
    desired = Math.max(1, Math.floor(totalCores * 0.50));
  } else if (p >= 0.25) {
    desired = Math.max(1, Math.floor(totalCores * 0.75));
  } else {
    desired = totalCores;
  }

  if (desired < __state.bgCapCurrent) {
    __state.bgCapCurrent = desired;
    __state.bgCapCooldownUntilMs = timeMs + 12;
  } else if (desired > __state.bgCapCurrent && timeMs >= __state.bgCapCooldownUntilMs) {
    __state.bgCapCurrent = Math.min(desired, __state.bgCapCurrent + 1);
    __state.bgCapCooldownUntilMs = timeMs + 8;
  }
  return __state.bgCapCurrent;
}

function __estimateCriticalReqPerf(task, obs, activeRenderFrameIds) {
  const rec = __state.taskTracker.get(task.id);
  const accWork = rec ? rec.accWork : 0;
  const budget = __state.estFrameBudgetMs;
  const deadline =
    task.deadlineMs !== null && Number.isFinite(task.deadlineMs)
      ? task.deadlineMs
      : task.arrivalMs + budget;
  const remTimeMs = deadline - obs.timeMs;

  const isUi = task.kind === 'ui_frame';
  const hasPairedRender =
    task.frameId !== null && activeRenderFrameIds.has(task.frameId);
  const missMargin = 1 + 0.14 * __state.frameMissStreak;

  let estSelfRem;
  let estTotalRem;
  if (isUi) {
    const expected = __state.estUiWork * missMargin;
    estSelfRem = Math.max(expected - accWork, expected * 0.22);
    estTotalRem = hasPairedRender ? estSelfRem : estSelfRem + __state.estRenderWork * missMargin;
  } else if (task.kind === 'render_frame') {
    const expected = __state.estRenderWork * missMargin;
    estSelfRem = Math.max(expected - accWork, expected * 0.22);
    estTotalRem = estSelfRem;
  } else {
    const expected = (__state.estUiWork + __state.estRenderWork) * 0.55 * missMargin;
    estSelfRem = Math.max(expected - accWork, expected * 0.25);
    estTotalRem = estSelfRem;
  }

  // Smooth pacing window (~68% of budget) for low MAD(Δft), switch to rescue if tight
  const elapsed = Math.max(0, obs.timeMs - task.arrivalMs);
  const idealFinishFromNow =
    Math.max(budget * (0.68 - 0.04 * __state.frameMissStreak), 4.0) - elapsed;

  let reqPerf;
  if (remTimeMs <= 2.9 || __state.frameMissStreak >= 2 || idealFinishFromNow <= 1.2) {
    // Deadline rescue
    const safeRem = Math.max(0.55, remTimeMs * 0.72);
    reqPerf = estTotalRem / safeRem;
  } else {
    const targetRem = __clamp(idealFinishFromNow, 1.4, Math.max(1.4, remTimeMs * 0.80));
    reqPerf = estTotalRem / targetRem;
  }

  // If task has already executed significantly beyond normal, nudge upward
  if (task.runtimeMs > budget * 0.45 && accWork > 0.1) {
    reqPerf = Math.max(reqPerf, (estSelfRem / Math.max(0.8, remTimeMs * 0.65)) * 1.15);
  }
  return { reqPerf, remTimeMs, isRescue: remTimeMs <= 2.6 || __state.frameMissStreak >= 2 };
}

function __pickFreeCoreForCritical(
  task,
  reqPerf,
  isRescue,
  freeCores,
  coreById,
  obsClusterById,
  clusterActiveRoles
) {
  const prefCoreId =
    (task.prevCoreId !== null && freeCores.has(task.prevCoreId) ? task.prevCoreId : null) ??
    (task.frameId !== null ? __state.frameCoreById.get(task.frameId) : null) ??
    __state.lastFrameCoreId;
  const prefCore = prefCoreId !== null ? coreById.get(prefCoreId) : null;
  const prefClusterId = prefCore ? prefCore.clusterId : __state.lastFrameClusterId;

  let bestCore = null;
  let bestScore = Infinity;

  for (const cid of freeCores) {
    const core = coreById.get(cid);
    const prof = __state.clusterProfiles.get(core.clusterId);
    const obsC = obsClusterById.get(core.clusterId);
    if (!prof || !obsC) continue;

    const legal = __getLegalOpps(prof, obsC.maxAllowedFreqMhz);
    const maxLegalOpp = legal[legal.length - 1];
    const maxLegalRate = prof.ipcEst * (maxLegalOpp / 1000);
    const canMeet = maxLegalRate >= reqPerf;

    let score = 0;
    if (!canMeet) {
      // Heavy penalty if cluster cannot satisfy required rate even at max legal OPP
      score += 400 + (reqPerf - maxLegalRate) * 260;
    } else {
      const targetOpp = __ceilOpp(legal, (reqPerf / prof.ipcEst) * 1000);
      const frac = targetOpp / Math.max(prof.maxOpp, 1);
      // Approximate energy cost per work: superlinear above sweet spot
      const overSweet = Math.max(0, targetOpp - prof.sweetFreqMhz) / Math.max(prof.maxOpp, 1);
      score += 20 + frac * 18 + overSweet * overSweet * 95;
      // Mild preference against putting frames on weakest cluster when stronger exist
      if (__state.clustersByPerf.length > 1 && prof.tier === 'little' && !isRescue) {
        score += 36;
      }
      // Prefer headroom on cluster if we suddenly need to boost mid-frame
      const headroomFrac = (maxLegalRate - reqPerf) / Math.max(reqPerf, 0.2);
      if (headroomFrac < 0.18) score += 28;
    }

    // Strong migration-avoidance bonus for exact core / same cluster
    if (prefCoreId !== null && cid === prefCoreId) {
      score -= 32;
    } else if (prefClusterId !== null && core.clusterId === prefClusterId) {
      score -= 18;
    }

    // Avoid sharing cluster with already-assigned background tasks
    const roles = clusterActiveRoles.get(core.clusterId);
    if (roles && roles.bg > 0) score += 14;

    if (score < bestScore) {
      bestScore = score;
      bestCore = core;
    }
  }
  return bestCore;
}

function __pickFreeCoreForBurst(
  task,
  freeCores,
  coreById,
  obsClusterById,
  clusterActiveRoles
) {
  const prefCoreId = task.prevCoreId;
  const prefClusterId =
    prefCoreId !== null && coreById.has(prefCoreId) ? coreById.get(prefCoreId).clusterId : null;
  const fastestClusterId = __state.clustersByPerf[0]?.id ?? null;
  const hasNonLittle = __state.clustersByPerf.some((c) => c.tier !== 'little');

  let bestCore = null;
  let bestScore = Infinity;

  for (const cid of freeCores) {
    const core = coreById.get(cid);
    const prof = __state.clusterProfiles.get(core.clusterId);
    const obsC = obsClusterById.get(core.clusterId);
    if (!prof || !obsC) continue;

    const legal = __getLegalOpps(prof, obsC.maxAllowedFreqMhz);
    const maxLegalRate = prof.ipcEst * (legal[legal.length - 1] / 1000);
    const roles = clusterActiveRoles.get(core.clusterId);

    // Balance fast completion (p90) against thermal/cluster isolation
    let score = 100 - maxLegalRate * 16;
    if (hasNonLittle && prof.tier === 'little') score += 65;
    if (__state.thermalPressure > 0.55 && core.clusterId === fastestClusterId && __state.clustersByPerf.length >= 2) {
      score += 18; // save hottest prime rail when warm if mid/big is free
    }
    if (roles && roles.bg > 0) score += 20;
    if (roles && roles.frame > 0) score += 8; // mild preference for clean rail unless shared cluster avoids migration

    if (prefCoreId !== null && cid === prefCoreId) score -= 34;
    else if (prefClusterId !== null && core.clusterId === prefClusterId) score -= 18;

    if (score < bestScore) {
      bestScore = score;
      bestCore = core;
    }
  }
  return bestCore;
}

function __pickFreeCoreForLowPrio(
  task,
  kind,
  freeCores,
  coreById,
  clusterActiveRoles
) {
  const prefCoreId = task.prevCoreId;
  const prefClusterId =
    prefCoreId !== null && coreById.has(prefCoreId) ? coreById.get(prefCoreId).clusterId : null;
  const fastestClusterId = __state.clustersByPerf[0]?.id ?? null;
  const effRank = new Map();
  for (let i = 0; i < __state.clustersByEff.length; i++) {
    effRank.set(__state.clustersByEff[i].id, i);
  }
  const hasMultipleClusters = __state.clustersByEff.length >= 2;
  const p = __state.thermalPressure;

  let bestCore = null;
  let bestScore = Infinity;

  for (const cid of freeCores) {
    const core = coreById.get(cid);
    const prof = __state.clusterProfiles.get(core.clusterId);
    if (!prof) continue;
    const rank = effRank.get(core.clusterId) ?? 0;
    const roles = clusterActiveRoles.get(core.clusterId);

    // Strictly avoid polluting boosted frame/burst clusters under DVFS sharing
    if (hasMultipleClusters && roles && (roles.frame > 0 || roles.burst > 0)) {
      continue;
    }
    // Under moderate+ thermal pressure, keep bg_compute off hottest prime cluster
    if (hasMultipleClusters && kind === 'bg_compute' && p >= 0.35 && core.clusterId === fastestClusterId) {
      continue;
    }

    let score = rank * 35;
    if (hasMultipleClusters && core.clusterId === fastestClusterId) {
      score += kind === 'bg_compute' ? 40 : 50;
    }
    // Slight preference to keep io_worker off prime and near eff cores
    if (prefCoreId !== null && cid === prefCoreId) score -= 24;
    else if (prefClusterId !== null && core.clusterId === prefClusterId) score -= 12;

    if (score < bestScore) {
      bestScore = score;
      bestCore = core;
    }
  }
  return bestCore;
}

function decide(obs) {
  const coreAssignments = {};
  const clusterFreqMhz = {};

  if (!obs || !Array.isArray(obs.cores) || !Array.isArray(obs.clusters)) {
    return { coreAssignments, clusterFreqMhz };
  }

  // Handle time reset without explicit reset() call
  if (__state.prevTimeMs >= 0 && obs.timeMs < __state.prevTimeMs) {
    __resetRuntimeState();
  }

  __ensureProfilesFromObs(obs);
  const dt = __state.prevTimeMs >= 0 ? Math.max(1, obs.timeMs - __state.prevTimeMs) : (obs.tickMs || 1);
  const headroom = __updateThermalState(obs, dt);

  const coreById = new Map();
  const freeCores = new Set();
  for (let i = 0; i < obs.cores.length; i++) {
    const c = obs.cores[i];
    coreById.set(c.coreId, c);
    freeCores.add(c.coreId);
    coreAssignments[c.coreId] = null;
  }

  const obsClusterById = new Map();
  const clusterActiveRoles = new Map();
  const clusterAssignedTasks = new Map();
  for (let i = 0; i < obs.clusters.length; i++) {
    const oc = obs.clusters[i];
    const cid = String(oc.id);
    obsClusterById.set(cid, oc);
    clusterActiveRoles.set(cid, { frame: 0, burst: 0, io: 0, bg: 0 });
    clusterAssignedTasks.set(cid, []);
  }

  const tasks = Array.isArray(obs.tasks) ? obs.tasks : [];
  __updateTaskAndFrameTracking(obs, obsClusterById);

  const critTasks = [];
  const burstTasks = [];
  const ioTasks = [];
  const bgTasks = [];
  const activeRenderFrameIds = new Set();

  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    if (t.isFrameCritical || t.kind === 'ui_frame' || t.kind === 'render_frame') {
      critTasks.push(t);
      if (t.kind === 'render_frame' && t.frameId !== null) activeRenderFrameIds.add(t.frameId);
    } else if (t.kind === 'interactive_burst') {
      burstTasks.push(t);
    } else if (t.kind === 'io_worker') {
      ioTasks.push(t);
    } else {
      bgTasks.push(t);
    }
  }

  // Tier 0: EDF, ui_frame before render_frame for same frame, then priority & wait time
  critTasks.sort((a, b) => {
    const da = a.deadlineMs !== null && Number.isFinite(a.deadlineMs) ? a.deadlineMs : a.arrivalMs + __state.estFrameBudgetMs;
    const db = b.deadlineMs !== null && Number.isFinite(b.deadlineMs) ? b.deadlineMs : b.arrivalMs + __state.estFrameBudgetMs;
    if (Math.abs(da - db) > 0.01) return da - db;
    if (a.kind !== b.kind) {
      if (a.kind === 'ui_frame') return -1;
      if (b.kind === 'ui_frame') return 1;
    }
    if (a.priority !== b.priority) return a.priority - b.priority;
    return b.runnableMs - a.runnableMs;
  });

  // Tier 1: Protect interactive bursts strictly ahead of bg_compute (no starvation)
  burstTasks.sort((a, b) => {
    const aHasDl = a.deadlineMs !== null && Number.isFinite(a.deadlineMs);
    const bHasDl = b.deadlineMs !== null && Number.isFinite(b.deadlineMs);
    if (aHasDl && bHasDl && Math.abs(a.deadlineMs - b.deadlineMs) > 0.01) {
      return a.deadlineMs - b.deadlineMs;
    }
    if (aHasDl !== bHasDl) return aHasDl ? -1 : 1;
    const waitA = Math.max(0, obs.timeMs - a.arrivalMs);
    const waitB = Math.max(0, obs.timeMs - b.arrivalMs);
    if (Math.abs(waitB - waitA) > 1.5) return waitB - waitA;
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.id - b.id;
  });

  // Tier 2: Quick I/O workers (favor higher ioWaitRatio and longer wait)
  ioTasks.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    const scoreA = (a.ioWaitRatio ?? 0) * 6 + Math.max(0, a.runnableMs - a.runtimeMs);
    const scoreB = (b.ioWaitRatio ?? 0) * 6 + Math.max(0, b.runnableMs - b.runtimeMs);
    if (Math.abs(scoreB - scoreA) > 0.5) return scoreB - scoreA;
    return a.id - b.id;
  });

  // Tier 3: Background compute (running affinity + gentle aging against starvation)
  bgTasks.sort((a, b) => {
    const waitA = Math.max(0, a.runnableMs - a.runtimeMs);
    const waitB = Math.max(0, b.runnableMs - b.runtimeMs);
    const scoreA = (a.state === 'running' ? 14 : 0) + Math.min(waitA, 32) - a.priority * 0.2;
    const scoreB = (b.state === 'running' ? 14 : 0) + Math.min(waitB, 32) - b.priority * 0.2;
    if (Math.abs(scoreB - scoreA) > 0.5) return scoreB - scoreA;
    return a.id - b.id;
  });

  const usedTasks = new Set();
  const nextAssigned = new Map();
  const critReqByCluster = new Map();

  function assign(core, task, role) {
    if (!core || !task || !freeCores.has(core.coreId) || usedTasks.has(task.id)) return false;
    coreAssignments[core.coreId] = task.id;
    freeCores.delete(core.coreId);
    usedTasks.add(task.id);
    const cid = String(core.clusterId);
    clusterActiveRoles.get(cid)[role] += 1;
    clusterAssignedTasks.get(cid).push({ task, role });
    nextAssigned.set(task.id, { coreId: core.coreId, clusterId: cid });
    return true;
  }

  // Phase A: Frame-critical tasks
  for (let i = 0; i < critTasks.length && freeCores.size > 0; i++) {
    const t = critTasks[i];
    const req = __estimateCriticalReqPerf(t, obs, activeRenderFrameIds);
    const core = __pickFreeCoreForCritical(
      t,
      req.reqPerf,
      req.isRescue,
      freeCores,
      coreById,
      obsClusterById,
      clusterActiveRoles
    );
    if (assign(core, t, 'frame')) {
      const cid = String(core.clusterId);
      __state.lastFrameClusterId = cid;
      __state.lastFrameCoreId = core.coreId;
      __state.lastFrameActiveMs = obs.timeMs;
      if (t.frameId !== null) __state.frameCoreById.set(t.frameId, core.coreId);
      const prev = critReqByCluster.get(cid);
      if (!prev || req.reqPerf > prev.reqPerf) critReqByCluster.set(cid, req);
    }
  }

  // Phase B: Interactive bursts
  for (let i = 0; i < burstTasks.length && freeCores.size > 0; i++) {
    const t = burstTasks[i];
    const core = __pickFreeCoreForBurst(t, freeCores, coreById, obsClusterById, clusterActiveRoles);
    assign(core, t, 'burst');
  }

  // Phase C: I/O workers (thermal-gated lightly)
  const p = __state.thermalPressure;
  const ioCap = headroom < 0.08 ? 0 : p >= 0.72 ? 1 : p >= 0.50 ? 2 : obs.cores.length;
  let ioCount = 0;
  for (let i = 0; i < ioTasks.length && freeCores.size > 0 && ioCount < ioCap; i++) {
    const t = ioTasks[i];
    const core = __pickFreeCoreForLowPrio(t, 'io_worker', freeCores, coreById, clusterActiveRoles);
    if (assign(core, t, 'io')) ioCount++;
  }

  // Phase D: Background compute (thermal concurrency governor + cluster isolation)
  const bgCap = __computeBgCap(obs.cores.length, headroom, obs.timeMs);
  let bgCount = 0;
  for (let i = 0; i < bgTasks.length && freeCores.size > 0 && bgCount < bgCap; i++) {
    const t = bgTasks[i];
    const core = __pickFreeCoreForLowPrio(t, 'bg_compute', freeCores, coreById, clusterActiveRoles);
    if (assign(core, t, 'bg')) bgCount++;
  }

  // Cluster-shared DVFS selection
  for (let i = 0; i < obs.clusters.length; i++) {
    const oc = obs.clusters[i];
    const cid = String(oc.id);
    const prof = __state.clusterProfiles.get(cid);
    const legal = prof ? __getLegalOpps(prof, oc.maxAllowedFreqMhz) : __sortedUniqueOpps(oc.oppsMhz);
    const minLegal = legal[0];
    const maxLegal = legal[legal.length - 1];
    const assigned = clusterAssignedTasks.get(cid);
    const roles = clusterActiveRoles.get(cid);
    const prevFreq = __state.lastClusterFreq.get(cid) ?? (oc.currentFreqMhz || minLegal);

    let targetFreq = minLegal;
    let forceImmediate = false;

    if (assigned.length === 0) {
      // Drop immediately to minOpp when idle; tiny 1-tick grace only mid-frame gap
      const inFrameGap =
        cid === __state.lastFrameClusterId &&
        obs.timeMs - __state.lastFrameActiveMs <= 1.1 &&
        critTasks.length > 0;
      if (inFrameGap && prof) {
        targetFreq = __nearestOpp(legal, Math.min(prevFreq, prof.ecoFreqMhz));
      } else {
        targetFreq = minLegal;
        forceImmediate = true;
      }
    } else if (roles.frame > 0) {
      const req = critReqByCluster.get(cid);
      const reqFreqMhz = prof ? (req.reqPerf / prof.ipcEst) * 1000 : maxLegal;
      let desired = __ceilOpp(legal, Math.max(reqFreqMhz, prof ? prof.ecoFreqMhz : minLegal));

      // Gentle soft ceiling only on extreme thermal pressure (unless deadline rescue)
      if (!req.isRescue && p > 0.65 && prof) {
        const capFrac = __clamp(1.0 - (p - 0.65) * 0.9, 0.58, 1.0);
        const softCap = __nearestOpp(legal, prof.maxOpp * capFrac);
        desired = Math.min(desired, Math.max(softCap, prof.sweetFreqMhz));
      }
      // Pacing stability: avoid ±1 step flicker when steady
      if (!req.isRescue && desired < prevFreq && Math.abs(prevFreq - desired) <= (prof?.maxOpp ?? 2000) * 0.14) {
        const votes = (__state.downVoteCount.get(cid) ?? 0) + 1;
        __state.downVoteCount.set(cid, votes);
        targetFreq = votes >= 3 ? desired : prevFreq;
      } else {
        __state.downVoteCount.set(cid, 0);
        targetFreq = desired;
        if (req.isRescue || desired > prevFreq) forceImmediate = true;
      }
    } else if (roles.burst > 0) {
      let maxUrgency = 0;
      let maxUtil = 0;
      for (let j = 0; j < assigned.length; j++) {
        if (assigned[j].role !== 'burst') continue;
        const t = assigned[j].task;
        const age = Math.max(0, obs.timeMs - t.arrivalMs);
        const u = Math.max(t.ewmaUtil ?? 0, t.recentWindowDemand ?? 0) / 1024;
        if (u > maxUtil) maxUtil = u;
        let urg = 0.35 + __clamp(age / 14, 0, 0.55) + u * 0.15;
        if (t.deadlineMs !== null && Number.isFinite(t.deadlineMs)) {
          const left = t.deadlineMs - obs.timeMs;
          if (left <= 4) urg = 1.0;
          else if (left <= 9) urg = Math.max(urg, 0.78);
        }
        if (urg > maxUrgency) maxUrgency = urg;
      }
      const lo = prof ? prof.sweetFreqMhz : minLegal;
      const hi = prof ? prof.midHighFreqMhz + (prof.maxOpp - prof.midHighFreqMhz) * (maxUrgency > 0.8 ? 0.8 : 0.25) : maxLegal;
      let desiredMhz = lo + (hi - lo) * __clamp(maxUrgency, 0, 1);

      // Moderate thermal ceiling on bursts to prevent wall-slamming
      if (p > 0.42 && prof) {
        const capFrac = __clamp(1.0 - (p - 0.42) * 0.85, 0.45, 1.0);
        desiredMhz = Math.min(desiredMhz, prof.maxOpp * capFrac);
      }
      targetFreq = __ceilOpp(legal, desiredMhz);
      if (targetFreq > prevFreq) forceImmediate = true;
    } else if (roles.bg === 0 && roles.io > 0) {
      let maxUtil = 0;
      for (let j = 0; j < assigned.length; j++) {
        const t = assigned[j].task;
        const effUtil = (Math.max(t.ewmaUtil ?? 0, t.recentWindowDemand ?? 0) / 1024) * (1 - (t.ioWaitRatio ?? 0) * 0.5);
        if (effUtil > maxUtil) maxUtil = effUtil;
      }
      const upper = prof ? (p > 0.55 ? prof.ecoFreqMhz : prof.sweetFreqMhz) : maxLegal;
      targetFreq = __nearestOpp(legal, minLegal + (upper - minLegal) * __clamp(maxUtil, 0.1, 1));
    } else {
      // Background compute (possibly mixed with io_worker): stay at energy sweet spot, pull down with heat
      let maxUtil = 0;
      for (let j = 0; j < assigned.length; j++) {
        const t = assigned[j].task;
        const u = Math.max(t.ewmaUtil ?? 0, t.recentWindowDemand ?? 0) / 1024;
        if (u > maxUtil) maxUtil = u;
      }
      if (!prof) {
        targetFreq = minLegal;
      } else {
        let capMhz = prof.sweetFreqMhz;
        if (p >= 0.58) {
          capMhz = minLegal + (prof.ecoFreqMhz - minLegal) * __clamp((0.85 - p) / 0.27, 0, 1);
        } else if (p >= 0.30) {
          capMhz = prof.ecoFreqMhz + (prof.sweetFreqMhz - prof.ecoFreqMhz) * __clamp((0.58 - p) / 0.28, 0, 1);
        }
        const demandTarget = minLegal + (capMhz - minLegal) * __clamp(maxUtil, 0.25, 1.0);
        targetFreq = __nearestOpp(legal, Math.min(demandTarget, capMhz));
      }
    }

    // Clamp strictly into legal OPPs and apply anti-chatter hysteresis on downshifts
    targetFreq = __clamp(targetFreq, minLegal, maxLegal);
    const snappedTarget = __nearestOpp(legal, targetFreq);
    const clampedPrev = __clamp(prevFreq, minLegal, maxLegal);

    let chosenFreq = snappedTarget;
    if (!forceImmediate && roles.frame === 0 && snappedTarget < clampedPrev) {
      const votes = (__state.downVoteCount.get(cid) ?? 0) + 1;
      __state.downVoteCount.set(cid, votes);
      if (votes < 2 && p < 0.72) chosenFreq = __nearestOpp(legal, clampedPrev);
      else __state.downVoteCount.set(cid, 0);
    } else if (snappedTarget >= clampedPrev || forceImmediate) {
      __state.downVoteCount.set(cid, 0);
    }

    // Final guarantee: exact member of legal OPPs
    clusterFreqMhz[cid] = __nearestOpp(legal, chosenFreq);
    __state.lastClusterFreq.set(cid, clusterFreqMhz[cid]);
  }

  __state.lastAssigned = nextAssigned;
  __state.prevTimeMs = obs.timeMs;
  return { coreAssignments, clusterFreqMhz };
}
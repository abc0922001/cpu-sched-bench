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
  let
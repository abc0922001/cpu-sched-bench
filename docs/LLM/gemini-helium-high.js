// cpu-sched-bench v1.1.0 general-cross-soc scheduler (pure ES2022, blind-mode safe)

const __CSB = (() => {
  const TIERS_IPC_FALLBACK = Object.freeze({
    prime: 1.35,
    big: 1.12,
    mid: 0.88,
    little: 0.58,
  });

  const state = {
    // Hardware profiles from reset(soc)
    hasSocProfile: false,
    hasExactPower: false,
    hasExactThermal: false,
    clusterProfiles: new Map(), // clusterId -> profile
    clustersByPerf: [],
    clustersByEff: [],
    migIntraUs: 15,
    migInterUs: 120,
    thermalCfg: {
      tEnvDefaultC: 25,
      cCoreJPerK: 0.35,
      cSkinJPerK: 12.0,
      rCoreToSkinKPerW: 6.0,
      rSkinToEnvNomKPerW: 9.0,
      leakageBetaPerK: 0.025,
      tCoreSoftThrottleC: 82,
      tCoreHardThrottleC: 95,
      tSkinSoftThrottleC: 44,
      tSkinHardThrottleC: 48,
      minThrottleRatio: 0.45,
    },

    // Runtime thermal & RC estimator
    prevTimeMs: -1,
    thermalInit: false,
    tEnvEstC: 25,
    prevTCoreC: 30,
    prevTSkinC: 25,
    prevHeadroom: 1.0,
    emaDCoreCPerMs: 0,
    emaDSkinCPerMs: 0,
    rSaEstKPerW: 9.0,
    skinWinStartMs: -1,
    skinWinStartC: 25,
    skinWinCoreSum: 0,
    skinWinSkinSum: 0,
    skinWinCount: 0,
    smoothedBudgetMw: 1e6,
    thermalPressure: 0,
    bgAdmitCooldownUntilMs: 0,

    // Per-cluster DVFS state
    lastClusterFreqMhz: new Map(),
    downVoteCount: new Map(),

    // Frame & task tracking (blind-mode normalized work units)
    estFrameBudgetMs: 8.3333,
    estUiWork: 2.0,
    madUiWork: 0.25,
    estRenderWork: 2.3,
    madRenderWork: 0.28,
    workPriorSeeded: false,
    frameMissStreak: 0,
    lastFrameClusterId: null,
    lastFrameCoreId: null,
    lastFrameActiveMs: -100,
    frameInfoById: new Map(),   // fKey -> { firstArrivalMs, deadlineMs, lastSeenMs, settled }
    lastRenderCoreById: null,
    taskTracker: new Map(),     // taskId -> tracking record
    lastAssigned: new Map(),    // taskId -> { coreId, clusterId, role }
    prevBgRunningIds: new Set(),
  };

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function isPosNum(v) {
    return typeof v === 'number' && Number.isFinite(v) && v > 0;
  }

  function isFiniteNum(v) {
    return typeof v === 'number' && Number.isFinite(v);
  }

  function sortedUniqueNums(arr) {
    if (!Array.isArray(arr) || arr.length === 0) return [];
    const tmp = [];
    for (let i = 0; i < arr.length; i++) {
      if (isPosNum(arr[i])) tmp.push(arr[i]);
    }
    if (tmp.length === 0) return [];
    tmp.sort((a, b) => a - b);
    const out = [tmp[0]];
    for (let i = 1; i < tmp.length; i++) {
      if (tmp[i] !== out[out.length - 1]) out.push(tmp[i]);
    }
    return out;
  }

  function getLegalOppsMhz(prof, obsMaxAllowedMhz) {
    const all = prof.sortedFreqs;
    if (all.length === 0) return [0];
    if (!isPosNum(obsMaxAllowedMhz)) return all;
    const out = [];
    for (let i = 0; i < all.length; i++) {
      if (all[i] <= obsMaxAllowedMhz + 1e-6) out.push(all[i]);
    }
    return out.length > 0 ? out : [all[0]];
  }

  function nearestVal(sorted, target) {
    if (sorted.length === 0) return 0;
    let best = sorted[0];
    let bestDiff = Math.abs(best - target);
    for (let i = 1; i < sorted.length; i++) {
      const d = Math.abs(sorted[i] - target);
      if (d < bestDiff) {
        bestDiff = d;
        best = sorted[i];
      }
    }
    return best;
  }

  function ceilVal(sorted, target) {
    for (let i = 0; i < sorted.length; i++) {
      if (sorted[i] >= target - 1e-6) return sorted[i];
    }
    return sorted[sorted.length - 1];
  }

  function leakPowerMw(prof, tCoreC, voltageMv) {
    if (!prof.hasExactPower) return 0;
    const beta = state.thermalCfg.leakageBetaPerK;
    const expTerm = Math.exp(clamp(beta * (tCoreC - 25), -2.5, 4.0));
    const vRatio = prof.vNomMv > 0 && isPosNum(voltageMv)
      ? clamp(voltageMv / prof.vNomMv, 0.55, 1.85)
      : 1.0;
    return prof.leakageBaseMw * expTerm * vRatio;
  }

  function getOppRecord(prof, freqMhz) {
    const rec = prof.oppByFreq.get(freqMhz);
    if (rec) return rec;
    const nearest = nearestVal(prof.sortedFreqs, freqMhz);
    return prof.oppByFreq.get(nearest) || null;
  }

  function coreActivePowerMw(prof, freqMhz, tCoreC) {
    if (!prof.hasExactPower) return 0;
    const opp = getOppRecord(prof, freqMhz);
    if (!opp) return 0;
    return opp.dynamicPowerMw + leakPowerMw(prof, tCoreC, opp.voltageMv);
  }

  function coreIdlePowerMw(prof, tCoreC) {
    if (!prof.hasExactPower) return 0;
    return prof.idlePowerMw + 0.35 * leakPowerMw(prof, tCoreC, prof.minVoltageMv);
  }

  function workRatePerMs(prof, freqMhz) {
    return (freqMhz / 1000) * prof.ipcFactor;
  }

  function energyPerWork(prof, freqMhz, tCoreC) {
    const rate = Math.max(workRatePerMs(prof, freqMhz), 1e-6);
    if (prof.hasExactPower) {
      return coreActivePowerMw(prof, freqMhz, tCoreC) / rate;
    }
    // Fallback approximation when reset(soc) was not invoked
    const fFrac = freqMhz / Math.max(prof.maxFreqMhz, 1);
    const pApprox = 0.25 + Math.pow(fFrac, 2.6);
    return pApprox / rate;
  }

  function pickBgOpps(prof, legalFreqs, tCoreC, allowThroughputBoost) {
    let minE = Infinity;
    let minEIdx = 0;
    const epw = new Array(legalFreqs.length);
    for (let i = 0; i < legalFreqs.length; i++) {
      const e = energyPerWork(prof, legalFreqs[i], tCoreC);
      epw[i] = e;
      if (e < minE) {
        minE = e;
        minEIdx = i;
      }
    }
    // When cool with ample headroom, pick fastest OPP within +7% of min energy-per-work
    let sweetIdx = minEIdx;
    if (allowThroughputBoost && minE > 0) {
      for (let i = minEIdx + 1; i < legalFreqs.length; i++) {
        if (epw[i] <= minE * 1.07) {
          sweetIdx = i;
        } else {
          break;
        }
      }
    }
    return {
      minEIdx,
      sweetIdx,
      minEFreqMhz: legalFreqs[minEIdx],
      sweetFreqMhz: legalFreqs[sweetIdx],
    };
  }

  function buildClusterProfilesFromSoc(soc) {
    state.clusterProfiles.clear();
    state.clustersByPerf = [];
    state.clustersByEff = [];
    state.hasSocProfile = false;
    state.hasExactPower = false;
    state.hasExactThermal = false;

    if (!soc || !Array.isArray(soc.clusters) || soc.clusters.length === 0) return;

    if (soc.migrationCostUs) {
      if (isFiniteNum(soc.migrationCostUs.intraCluster) && soc.migrationCostUs.intraCluster >= 0) {
        state.migIntraUs = soc.migrationCostUs.intraCluster;
      }
      if (isFiniteNum(soc.migrationCostUs.interCluster) && soc.migrationCostUs.interCluster >= 0) {
        state.migInterUs = soc.migrationCostUs.interCluster;
      }
    }

    if (soc.thermal) {
      const th = soc.thermal;
      const cfg = state.thermalCfg;
      if (isFiniteNum(th.tEnvDefaultC)) cfg.tEnvDefaultC = th.tEnvDefaultC;
      if (isPosNum(th.cCoreJPerK)) cfg.cCoreJPerK = th.cCoreJPerK;
      if (isPosNum(th.cSkinJPerK)) cfg.cSkinJPerK = th.cSkinJPerK;
      if (isPosNum(th.rCoreToSkinKPerW)) cfg.rCoreToSkinKPerW = th.rCoreToSkinKPerW;
      if (isPosNum(th.rSkinToEnvNomKPerW)) cfg.rSkinToEnvNomKPerW = th.rSkinToEnvNomKPerW;
      if (isFiniteNum(th.leakageBetaPerK) && th.leakageBetaPerK >= 0) cfg.leakageBetaPerK = th.leakageBetaPerK;
      if (isFiniteNum(th.tCoreSoftThrottleC)) cfg.tCoreSoftThrottleC = th.tCoreSoftThrottleC;
      if (isFiniteNum(th.tCoreHardThrottleC)) cfg.tCoreHardThrottleC = th.tCoreHardThrottleC;
      if (isFiniteNum(th.tSkinSoftThrottleC)) cfg.tSkinSoftThrottleC = th.tSkinSoftThrottleC;
      if (isFiniteNum(th.tSkinHardThrottleC)) cfg.tSkinHardThrottleC = th.tSkinHardThrottleC;
      if (isPosNum(th.minThrottleRatio)) cfg.minThrottleRatio = clamp(th.minThrottleRatio, 0.05, 1.0);
      state.rSaEstKPerW = cfg.rSkinToEnvNomKPerW;
      state.hasExactThermal =
        isPosNum(th.cCoreJPerK) &&
        isPosNum(th.cSkinJPerK) &&
        isPosNum(th.rCoreToSkinKPerW) &&
        isPosNum(th.rSkinToEnvNomKPerW) &&
        isFiniteNum(th.tCoreSoftThrottleC) &&
        isFiniteNum(th.tSkinSoftThrottleC);
    }

    let anyExactPower = true;
    for (let i = 0; i < soc.clusters.length; i++) {
      const rc = soc.clusters[i];
      if (!rc) continue;
      const id = String(rc.id);
      const tier = typeof rc.tier === 'string' && TIERS_IPC_FALLBACK[rc.tier] ? rc.tier : 'mid';
      const rawOpps = Array.isArray(rc.opps) ? rc.opps : [];
      const oppRecords = [];
      let clusterExactPower = rawOpps.length > 0;

      for (let j = 0; j < rawOpps.length; j++) {
        const o = rawOpps[j];
        if (!o || !isPosNum(o.freqMhz)) continue;
        const hasDyn = isFiniteNum(o.dynamicPowerMw) && o.dynamicPowerMw >= 0;
        const hasV = isPosNum(o.voltageMv);
        if (!hasDyn) clusterExactPower = false;
        oppRecords.push({
          freqMhz: o.freqMhz,
          voltageMv: hasV ? o.voltageMv : 0,
          dynamicPowerMw: hasDyn ? o.dynamicPowerMw : 0,
          capacity: isPosNum(o.capacity) ? o.capacity : 0,
        });
      }

      if (oppRecords.length === 0) continue;
      oppRecords.sort((a, b) => a.freqMhz - b.freqMhz);

      const dedup = [oppRecords[0]];
      for (let j = 1; j < oppRecords.length; j++) {
        if (oppRecords[j].freqMhz !== dedup[dedup.length - 1].freqMhz) {
          dedup.push(oppRecords[j]);
        }
      }

      const sortedFreqs = dedup.map((o) => o.freqMhz);
      const oppByFreq = new Map();
      for (let j = 0; j < dedup.length; j++) {
        oppByFreq.set(dedup[j].freqMhz, dedup[j]);
      }

      const vNomIdx = Math.floor(dedup.length * 0.5);
      const vNomMv = dedup[vNomIdx].voltageMv > 0 ? dedup[vNomIdx].voltageMv : 0;
      const minVoltageMv = dedup[0].voltageMv > 0 ? dedup[0].voltageMv : vNomMv;
      const ipcFactor = isPosNum(rc.ipcFactor) ? rc.ipcFactor : TIERS_IPC_FALLBACK[tier];
      const dvfsTransitionUs = isFiniteNum(rc.dvfsTransitionUs) && rc.dvfsTransitionUs >= 0
        ? rc.dvfsTransitionUs
        : 60;
      const idlePowerMw = isFiniteNum(rc.idlePowerMw) && rc.idlePowerMw >= 0 ? rc.idlePowerMw : 0;
      const leakageBaseMw = isFiniteNum(rc.leakageBaseMw) && rc.leakageBaseMw >= 0 ? rc.leakageBaseMw : 0;
      const coreCount = isPosNum(rc.coreCount) ? rc.coreCount : 1;

      if (!clusterExactPower) anyExactPower = false;

      const minFreqMhz = sortedFreqs[0];
      const maxFreqMhz = sortedFreqs[sortedFreqs.length - 1];
      const prof = {
        id,
        tier,
        coreCount,
        ipcFactor,
        sortedFreqs,
        oppByFreq,
        minFreqMhz,
        maxFreqMhz,
        vNomMv,
        minVoltageMv,
        idlePowerMw,
        leakageBaseMw,
        dvfsTransitionUs,
        downVotesNeeded: clamp(Math.round(dvfsTransitionUs / 45), 2, 6),
        hasExactPower: clusterExactPower,
        peakRate: (maxFreqMhz / 1000) * ipcFactor,
        baseMinEpw: 0,
      };
      prof.baseMinEpw = energyPerWork(prof, minFreqMhz, 45);
      for (let j = 1; j < sortedFreqs.length; j++) {
        const e = energyPerWork(prof, sortedFreqs[j], 45);
        if (e < prof.baseMinEpw) prof.baseMinEpw = e;
      }

      state.clusterProfiles.set(id, prof);
      state.clustersByPerf.push(prof);
      state.clustersByEff.push(prof);
    }

    state.hasSocProfile = state.clusterProfiles.size > 0;
    state.hasExactPower = state.hasSocProfile && anyExactPower;
    sortClusters();
  }

  function buildClusterProfilesFromObs(obsClusters) {
    state.clusterProfiles.clear();
    state.clustersByPerf = [];
    state.clustersByEff = [];
    state.hasSocProfile = false;
    state.hasExactPower = false;
    state.hasExactThermal = false;

    for (let i = 0; i < obsClusters.length; i++) {
      const oc = obsClusters[i];
      if (!oc) continue;
      const id = String(oc.id);
      const tier = typeof oc.tier === 'string' && TIERS_IPC_FALLBACK[oc.tier] ? oc.tier : 'mid';
      const sortedFreqs = sortedUniqueNums(oc.oppsMhz);
      if (sortedFreqs.length === 0) continue;
      const oppByFreq = new Map();
      for (let j = 0; j < sortedFreqs.length; j++) {
        oppByFreq.set(sortedFreqs[j], {
          freqMhz: sortedFreqs[j],
          voltageMv: 0,
          dynamicPowerMw: 0,
          capacity: 0,
        });
      }
      const ipcFactor = TIERS_IPC_FALLBACK[tier];
      const minFreqMhz = sortedFreqs[0];
      const maxFreqMhz = sortedFreqs[sortedFreqs.length - 1];
      const prof = {
        id,
        tier,
        coreCount: 1,
        ipcFactor,
        sortedFreqs,
        oppByFreq,
        minFreqMhz,
        maxFreqMhz,
        vNomMv: 0,
        minVoltageMv: 0,
        idlePowerMw: 0,
        leakageBaseMw: 0,
        dvfsTransitionUs: 60,
        downVotesNeeded: 2,
        hasExactPower: false,
        peakRate: (maxFreqMhz / 1000) * ipcFactor,
        baseMinEpw: 1.0 / Math.max((maxFreqMhz / 1000) * ipcFactor, 1e-6),
      };
      state.clusterProfiles.set(id, prof);
      state.clustersByPerf.push(prof);
      state.clustersByEff.push(prof);
    }
    sortClusters();
  }

  function sortClusters() {
    state.clustersByPerf.sort((a, b) => {
      if (Math.abs(b.peakRate - a.peakRate) > 1e-6) return b.peakRate - a.peakRate;
      if (b.maxFreqMhz !== a.maxFreqMhz) return b.maxFreqMhz - a.maxFreqMhz;
      return a.id.localeCompare(b.id);
    });
    state.clustersByEff.sort((a, b) => {
      if (Math.abs(a.baseMinEpw - b.baseMinEpw) > 1e-6) return a.baseMinEpw - b.baseMinEpw;
      if (a.maxFreqMhz !== b.maxFreqMhz) return a.maxFreqMhz - b.maxFreqMhz;
      return a.id.localeCompare(b.id);
    });
  }

  function seedWorkPrior() {
    const byPerf = state.clustersByPerf;
    if (byPerf.length === 0) {
      state.estUiWork = 2.0;
      state.madUiWork = 0.25;
      state.estRenderWork = 2.3;
      state.madRenderWork = 0.28;
      state.workPriorSeeded = false;
      return;
    }
    const ref = byPerf.length >= 2 && byPerf[1].tier !== 'little' ? byPerf[1] : byPerf[0];
    const midRate = workRatePerMs(ref, ref.sortedFreqs[Math.floor(ref.sortedFreqs.length * 0.5)]);
    state.estUiWork = Math.max(0.5, midRate * 1.9);
    state.madUiWork = state.estUiWork * 0.12;
    state.estRenderWork = Math.max(0.6, midRate * 2.2);
    state.madRenderWork = state.estRenderWork * 0.12;
    state.workPriorSeeded = true;
  }

  function resetRuntimeState() {
    state.prevTimeMs = -1;
    state.thermalInit = false;
    state.tEnvEstC = state.thermalCfg.tEnvDefaultC;
    state.prevTCoreC = 30;
    state.prevTSkinC = state.thermalCfg.tEnvDefaultC;
    state.prevHeadroom = 1.0;
    state.emaDCoreCPerMs = 0;
    state.emaDSkinCPerMs = 0;
    state.rSaEstKPerW = state.thermalCfg.rSkinToEnvNomKPerW;
    state.skinWinStartMs = -1;
    state.skinWinStartC = state.thermalCfg.tEnvDefaultC;
    state.skinWinCoreSum = 0;
    state.skinWinSkinSum = 0;
    state.skinWinCount = 0;
    state.smoothedBudgetMw = 1e6;
    state.thermalPressure = 0;
    state.bgAdmitCooldownUntilMs = 0;
    state.lastClusterFreqMhz.clear();
    state.downVoteCount.clear();
    state.estFrameBudgetMs = 8.3333;
    state.frameMissStreak = 0;
    state.lastFrameClusterId = null;
    state.lastFrameCoreId = null;
    state.lastFrameActiveMs = -100;
    state.frameInfoById.clear();
    state.lastRenderCoreById = null;
    state.taskTracker.clear();
    state.lastAssigned.clear();
    state.prevBgRunningIds.clear();
    seedWorkPrior();
  }

  function reset(soc) {
    buildClusterProfilesFromSoc(soc);
    resetRuntimeState();
  }

  function updateThermalAndBudget(obs, dtMs) {
    const th = obs.thermal;
    const tCore = isFiniteNum(th?.tCoreC) ? th.tCoreC : 30;
    const tSkin = isFiniteNum(th?.tSkinC) ? th.tSkinC : state.thermalCfg.tEnvDefaultC;
    const headroom = clamp(isFiniteNum(th?.thermalHeadroom) ? th.thermalHeadroom : 1.0, 0, 1);
    const capRatio = clamp(isFiniteNum(th?.thermalCapRatio) ? th.thermalCapRatio : 1.0, 0, 1);

    if (!state.thermalInit) {
      state.thermalInit = true;
      state.tEnvEstC = clamp(tSkin, 10, 40);
      state.prevTCoreC = tCore;
      state.prevTSkinC = tSkin;
      state.prevHeadroom = headroom;
      state.skinWinStartMs = obs.timeMs;
      state.skinWinStartC = tSkin;
      state.skinWinCoreSum = tCore;
      state.skinWinSkinSum = tSkin;
      state.skinWinCount = 1;
      state.thermalPressure = 1 - headroom;
    } else {
      if (tSkin < state.tEnvEstC) state.tEnvEstC = clamp(tSkin, 10, 40);

      const dCore = clamp((tCore - state.prevTCoreC) / dtMs, -1.5, 1.5);
      const dSkin = clamp((tSkin - state.prevTSkinC) / dtMs, -0.1, 0.1);
      const aFast = 1 - Math.exp(-dtMs / 10);
      const aSlow = 1 - Math.exp(-dtMs / 50);
      state.emaDCoreCPerMs += (dCore - state.emaDCoreCPerMs) * aFast;
      state.emaDSkinCPerMs += (dSkin - state.emaDSkinCPerMs) * aSlow;
      state.prevTCoreC = tCore;
      state.prevTSkinC = tSkin;
      state.prevHeadroom = headroom;

      // Online R_sa identification from 2-node RC skin equation over 45ms windows
      if (state.hasExactThermal) {
        state.skinWinCoreSum += tCore;
        state.skinWinSkinSum += tSkin;
        state.skinWinCount += 1;
        const winMs = obs.timeMs - state.skinWinStartMs;
        if (winMs >= 45) {
          const avgCore = state.skinWinCoreSum / state.skinWinCount;
          const avgSkin = state.skinWinSkinSum / state.skinWinCount;
          const dtWinS = winMs / 1000;
          const dSkinDt = (tSkin - state.skinWinStartC) / dtWinS;
          const cfg = state.thermalCfg;
          const pCS = (avgCore - avgSkin) / cfg.rCoreToSkinKPerW;
          const pToEnv = pCS - cfg.cSkinJPerK * dSkinDt;
          const skinRise = avgSkin - state.tEnvEstC;
          if (skinRise >= 1.5 && pToEnv >= 0.15) {
            const rSample = clamp(
              skinRise / pToEnv,
              cfg.rSkinToEnvNomKPerW * 0.35,
              cfg.rSkinToEnvNomKPerW * 3.0
            );
            state.rSaEstKPerW += (rSample - state.rSaEstKPerW) * 0.08;
          }
          state.skinWinStartMs = obs.timeMs;
          state.skinWinStartC = tSkin;
          state.skinWinCoreSum = tCore;
          state.skinWinSkinSum = tSkin;
          state.skinWinCount = 1;
        }
      }
    }

    // Normalized thermal pressure fallback/guardrail
    const pInstant = 1 - headroom;
    const pCap = clamp((1 - capRatio) * 1.45, 0, 1);
    const pLook = clamp(
      pInstant + Math.max(0, state.emaDCoreCPerMs * 0.25) + Math.max(0, state.emaDSkinCPerMs * 14),
      0,
      1
    );
    const rawP = clamp(Math.max(pInstant, pLook, pCap), 0, 1);
    state.thermalPressure += (rawP - state.thermalPressure) * (rawP > state.thermalPressure ? 0.30 : 0.06);

    // Exact 2-node RC power budget (in mW)
    if (state.hasExactThermal && state.hasExactPower) {
      const cfg = state.thermalCfg;
      const coreSpan = Math.max(2, cfg.tCoreHardThrottleC - cfg.tCoreSoftThrottleC);
      const skinSpan = Math.max(1.5, cfg.tSkinHardThrottleC - cfg.tSkinSoftThrottleC);
      const marginCore = clamp(coreSpan * 0.15, 1.4, 3.0);
      const marginSkin = clamp(skinSpan * 0.12, 0.7, 1.8);
      const tCoreTarget = cfg.tCoreSoftThrottleC - marginCore;
      const tSkinTarget = cfg.tSkinSoftThrottleC - marginSkin;

      const tauCore = Math.max(0.05, cfg.cCoreJPerK * cfg.rCoreToSkinKPerW);
      const tauSkin = Math.max(1.0, cfg.cSkinJPerK * state.rSaEstKPerW);
      const lookCoreS = clamp(tauCore * 0.30, 0.08, 0.50);
      const lookSkinS = clamp(tauSkin * 0.15, 1.5, 12.0);

      const pEquilCoreW = Math.max(0.25, (tCoreTarget - tSkin) / cfg.rCoreToSkinKPerW);
      let pBudgetCoreW = pEquilCoreW + cfg.cCoreJPerK * (tCoreTarget - tCore) / lookCoreS;
      // Gentle derivative damping against sudden fast pulse waves when already warm
      if (headroom < 0.50 && state.emaDCoreCPerMs > 0.002) {
        const dPenaltyW = cfg.cCoreJPerK * (state.emaDCoreCPerMs * 1000) * 0.22;
        pBudgetCoreW -= Math.min(dPenaltyW, Math.max(0, pBudgetCoreW * 0.35));
      }
      pBudgetCoreW = Math.max(0.25, pBudgetCoreW);

      const pEquilSkinW = Math.max(0.25, (tSkinTarget - state.tEnvEstC) / state.rSaEstKPerW);
      const pBudgetSkinW = Math.max(
        0.25,
        pEquilSkinW + cfg.cSkinJPerK * (tSkinTarget - tSkin) / lookSkinS
      );

      let rawBudgetW = Math.min(pBudgetCoreW, pBudgetSkinW);
      if (capRatio < 0.99) {
        rawBudgetW *= clamp(capRatio * 0.92, 0.35, 1.0);
      } else if (headroom < 0.16) {
        rawBudgetW *= clamp(0.65 + headroom * 2.0, 0.45, 0.98);
      }
      const rawBudgetMw = rawBudgetW * 1000;

      if (state.smoothedBudgetMw > 5e5) {
        state.smoothedBudgetMw = rawBudgetMw;
      } else {
        const alpha = rawBudgetMw < state.smoothedBudgetMw ? 0.35 : 0.08;
        state.smoothedBudgetMw += (rawBudgetMw - state.smoothedBudgetMw) * alpha;
      }
    }

    return { tCore, tSkin, headroom, capRatio };
  }

  function updateTaskAndFrameTracking(obs, obsClusterById) {
    const seenTaskIds = new Set();
    const activeFrameKeys = new Set();
    const tasks = obs.tasks;

    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i];
      seenTaskIds.add(t.id);
      const isCrit = Boolean(t.isFrameCritical || t.kind === 'ui_frame' || t.kind === 'render_frame');
      let rec = state.taskTracker.get(t.id);

      if (!rec) {
        const ref = state.clustersByPerf[0];
        const initRate = ref ? workRatePerMs(ref, ref.sortedFreqs[Math.floor(ref.sortedFreqs.length * 0.5)]) : 1.0;
        rec = {
          id: t.id,
          kind: t.kind,
          isCrit,
          frameId: t.frameId,
          arrivalMs: t.arrivalMs,
          deadlineMs: t.deadlineMs,
          lastRuntimeMs: t.runtimeMs,
          accWork: Math.max(0, t.runtimeMs) * initRate,
        };
        state.taskTracker.set(t.id, rec);
      } else {
        const dRun = Math.max(0, t.runtimeMs - rec.lastRuntimeMs);
        if (dRun > 0) {
          const lastA = state.lastAssigned.get(t.id);
          const cid = lastA ? lastA.clusterId : null;
          const prof = cid !== null ? state.clusterProfiles.get(cid) : null;
          const oc = cid !== null ? obsClusterById.get(cid) : null;
          const freq = oc && isPosNum(oc.currentFreqMhz)
            ? oc.currentFreqMhz
            : (state.lastClusterFreqMhz.get(cid) ?? prof?.minFreqMhz ?? 1000);
          const rate = prof ? workRatePerMs(prof, freq) : 1.0;
          rec.accWork += dRun * rate;
        }
        rec.lastRuntimeMs = t.runtimeMs;
        rec.deadlineMs = t.deadlineMs;
      }

      if (isCrit) {
        const fKey = t.frameId !== null ? `f:${t.frameId}` : `t:${t.id}`;
        activeFrameKeys.add(fKey);
        let fi = state.frameInfoById.get(fKey);
        if (!fi) {
          const dl = isFiniteNum(t.deadlineMs) ? t.deadlineMs : t.arrivalMs + state.estFrameBudgetMs;
          fi = {
            firstArrivalMs: t.arrivalMs,
            deadlineMs: dl,
            lastSeenMs: obs.timeMs,
            settled: false,
          };
          state.frameInfoById.set(fKey, fi);
          // Only update frame budget from ui_frame / fresh frame start (never from render_frame spawn!)
          if (t.kind !== 'render_frame') {
            const span = dl - t.arrivalMs;
            if (span >= 4 && span <= 34) {
              state.estFrameBudgetMs += (span - state.estFrameBudgetMs) * 0.2;
            }
          }
        } else {
          if (t.arrivalMs < fi.firstArrivalMs) fi.firstArrivalMs = t.arrivalMs;
          if (isFiniteNum(t.deadlineMs)) fi.deadlineMs = t.deadlineMs;
          fi.lastSeenMs = obs.timeMs;
          fi.settled = false;
        }
      }
    }

    // Update work-unit EWMA + MAD upon task completion
    for (const [tid, rec] of state.taskTracker.entries()) {
      if (!seenTaskIds.has(tid)) {
        if (rec.isCrit && rec.accWork > 0.08) {
          const w = clamp(rec.accWork, 0.2, 100);
          if (rec.kind === 'ui_frame') {
            const err = Math.abs(w - state.estUiWork);
            const a = w > state.estUiWork ? 0.38 : 0.14;
            state.estUiWork += (w - state.estUiWork) * a;
            state.madUiWork += (err - state.madUiWork) * 0.20;
          } else if (rec.kind === 'render_frame') {
            const err = Math.abs(w - state.estRenderWork);
            const a = w > state.estRenderWork ? 0.38 : 0.14;
            state.estRenderWork += (w - state.estRenderWork) * a;
            state.madRenderWork += (err - state.madRenderWork) * 0.20;
          }
        }
        state.taskTracker.delete(tid);
        state.lastAssigned.delete(tid);
      }
    }

    // Evaluate jank streak after 1-tick handoff grace (prevents UI->Render gap false alarm)
    for (const [fKey, fi] of state.frameInfoById.entries()) {
      if (!activeFrameKeys.has(fKey)) {
        if (!fi.settled && obs.timeMs - fi.lastSeenMs >= (obs.tickMs || 1) * 1.5) {
          const doneAt = fi.lastSeenMs + (obs.tickMs || 1);
          if (doneAt > fi.deadlineMs + 0.05) {
            state.frameMissStreak = Math.min(4, state.frameMissStreak + 1);
          } else {
            state.frameMissStreak = Math.max(0, state.frameMissStreak - 0.5);
          }
          fi.settled = true;
        }
        if (obs.timeMs - fi.lastSeenMs > 28) {
          state.frameInfoById.delete(fKey);
        }
      }
    }
  }

  function estimateCriticalNeed(task, obs, activeRenderFrameIds) {
    const rec = state.taskTracker.get(task.id);
    const accWork = rec ? rec.accWork : 0;
    const fKey = task.frameId !== null ? `f:${task.frameId}` : `t:${task.id}`;
    const fi = state.frameInfoById.get(fKey);
    const budget = state.estFrameBudgetMs;
    const frameStartMs = fi ? fi.firstArrivalMs : task.arrivalMs;
    const deadlineMs = isFiniteNum(task.deadlineMs)
      ? task.deadlineMs
      : (fi ? fi.deadlineMs : frameStartMs + budget);
    const remTimeMs = deadlineMs - obs.timeMs;

    const missBoost = 1 + 0.12 * state.frameMissStreak;
    // Upper-quantile work estimate (absorbs ±8% workload perturbation cleanly)
    const uiExpected = (state.estUiWork + 0.85 * state.madUiWork) * missBoost;
    const renderExpected = (state.estRenderWork + 0.85 * state.madRenderWork) * missBoost;

    let estSelfRem;
    let estTotalRem;
    if (task.kind === 'ui_frame') {
      estSelfRem = Math.max(uiExpected - accWork, uiExpected * 0.20);
      const hasRenderNow = task.frameId !== null && activeRenderFrameIds.has(task.frameId);
      estTotalRem = hasRenderNow ? estSelfRem : estSelfRem + renderExpected;
    } else if (task.kind === 'render_frame') {
      estSelfRem = Math.max(renderExpected - accWork, renderExpected * 0.20);
      estTotalRem = estSelfRem;
    } else {
      const both = (uiExpected + renderExpected) * 0.52;
      estSelfRem = Math.max(both - accWork, both * 0.22);
      estTotalRem = estSelfRem;
    }

    // Align UI + Render toward a steady pacing finish fraction (~0.70 of budget -> tight MAD(Δft))
    const targetFrac = clamp(0.70 - 0.04 * state.frameMissStreak, 0.56, 0.72);
    const idealFinishFromNow = (frameStartMs + budget * targetFrac) - obs.timeMs;
    const isRescue = remTimeMs <= 2.7 || state.frameMissStreak >= 2 || accWork > uiExpected * 1.1 && task.kind === 'ui_frame';

    let reqRate;
    if (isRescue || idealFinishFromNow <= 1.2) {
      reqRate = estTotalRem / Math.max(0.55, remTimeMs * 0.74);
    } else {
      const targetRem = clamp(idealFinishFromNow, 1.35, Math.max(1.35, remTimeMs * 0.82));
      reqRate = estTotalRem / targetRem;
    }

    return { estTotalRem, remTimeMs, reqRate, isRescue };
  }

  function pickCoreForCritical(
    task,
    need,
    freeCores,
    coreById,
    obsClusterById,
    clusterRoles,
    clusterPlanFreq,
    tCore
  ) {
    const ownPrev = task.prevCoreId;
    const fallbackCore = task.kind === 'render_frame' && state.lastRenderCoreById !== null
      ? state.lastRenderCoreById
      : state.lastFrameCoreId;
    const prefCoreId = (ownPrev !== null && coreById.has(ownPrev)) ? ownPrev : fallbackCore;
    const prefClusterId = prefCoreId !== null && coreById.has(prefCoreId)
      ? String(coreById.get(prefCoreId).clusterId)
      : state.lastFrameClusterId;

    let best = null;
    let bestScore = Infinity;

    for (const cid of freeCores) {
      const core = coreById.get(cid);
      const cId = String(core.clusterId);
      const prof = state.clusterProfiles.get(cId);
      const oc = obsClusterById.get(cId);
      if (!prof || !oc) continue;

      const legal = getLegalOppsMhz(prof, oc.maxAllowedFreqMhz);
      const migUs = (prefCoreId !== null && cid === prefCoreId)
        ? 0
        : (prefClusterId !== null && cId === prefClusterId ? state.migIntraUs : state.migInterUs);
      const remTimeEff = Math.max(0.45, need.isRescue ? need.remTimeMs * 0.74 : need.remTimeMs * 0.78);
      const adjRate = need.reqRate + ((migUs / 1000) * need.reqRate) / remTimeEff;
      const reqFreq = (adjRate / prof.ipcFactor) * 1000;
      const maxLegalFreq = legal[legal.length - 1];
      const maxLegalRate = workRatePerMs(prof, maxLegalFreq);

      let score = 0;
      let targetFreq = maxLegalFreq;
      if (maxLegalRate < adjRate) {
        score += 1000 + (adjRate - maxLegalRate) * 450;
      } else {
        targetFreq = ceilVal(legal, reqFreq);
        const targetRate = workRatePerMs(prof, targetFreq);
        // Estimate true energy cost per work at current junction temp
        const epw = energyPerWork(prof, targetFreq, tCore);
        if (prof.hasExactPower) {
          score += epw * 0.25;
        } else {
          const frac = targetFreq / Math.max(prof.maxFreqMhz, 1);
          score += 20 + frac * 45 + Math.max(0, frac - 0.55) * 90;
        }
        // Favor having headroom to absorb mid-frame spikes
        if ((maxLegalRate - adjRate) / Math.max(adjRate, 0.2) < 0.16) score += 24;
        // Mild avoidance of weak little cluster unless strongly cheapest and uncontended
        if (state.clustersByPerf.length > 1 && prof.tier === 'little' && !need.isRescue && targetFreq > prof.maxFreqMhz * 0.80) {
          score += 32;
        }
        // Bonus if cluster is already planned high for another critical task (shared rail!)
        const alreadyPlan = clusterPlanFreq.get(cId);
        if (alreadyPlan && alreadyPlan >= targetFreq) score -= 18;
        if (targetRate < need.reqRate) score += 40;
      }

      // Migration cost penalty scaled linearly with actual migrationCostUs
      score += migUs * 0.22;
      // Avoid core currently holding bg_compute when another clean core exists on same cluster
      if (core.activeTaskId !== null && state.prevBgRunningIds.has(core.activeTaskId)) {
        score += 6;
      }
      const roles = clusterRoles.get(cId);
      if (roles && roles.bg > 0) score += 16;

      if (score < bestScore) {
        bestScore = score;
        best = { core, targetFreq };
      }
    }
    return best;
  }

  function pickCoreForBurst(
    task,
    freeCores,
    coreById,
    obsClusterById,
    clusterRoles,
    clusterPlanFreq,
    tCore,
    headroom
  ) {
    const prefCoreId = task.prevCoreId;
    const prefClusterId = prefCoreId !== null && coreById.has(prefCoreId)
      ? String(coreById.get(prefCoreId).clusterId)
      : null;
    const hasNonLittle = state.clustersByPerf.some((c) => c.tier !== 'little');
    const fastestId = state.clustersByPerf[0]?.id ?? null;

    let best = null;
    let bestScore = Infinity;

    for (const cid of freeCores) {
      const core = coreById.get(cid);
      const cId = String(core.clusterId);
      const prof = state.clusterProfiles.get(cId);
      const oc = obsClusterById.get(cId);
      if (!prof || !oc) continue;

      const legal = getLegalOppsMhz(prof, oc.maxAllowedFreqMhz);
      const maxLegalRate = workRatePerMs(prof, legal[legal.length - 1]);
      const roles = clusterRoles.get(cId);

      // Balance fast p90 completion against power & thermal stress
      let score = 120 - maxLegalRate * 22;
      if (hasNonLittle && prof.tier === 'little') score += 75;
      if (headroom < 0.35 && cId === fastestId && state.clustersByPerf.length >= 2) {
        score += 22;
      }
      // Bonus if joining an already-boosted frame cluster with spare core (zero extra DVFS ramp!)
      if (roles && roles.frame > 0 && headroom > 0.25 && clusterPlanFreq.has(cId)) {
        score -= 16;
      }
      if (prof.hasExactPower && headroom < 0.45) {
        const midF = legal[Math.floor(legal.length * 0.7)];
        score += energyPerWork(prof, midF, tCore) * 0.04;
      }

      const migUs = (prefCoreId !== null && cid === prefCoreId)
        ? 0
        : (prefClusterId !== null && cId === prefClusterId ? state.migIntraUs : state.migInterUs);
      score += migUs * 0.20;

      if (score < bestScore) {
        bestScore = score;
        best = core;
      }
    }
    return best;
  }

  function decide(obs) {
    const coreAssignments = {};
    const clusterFreqMhz = {};

    if (!obs || !Array.isArray(obs.cores) || !Array.isArray(obs.clusters)) {
      return { coreAssignments, clusterFreqMhz };
    }

    if (state.prevTimeMs >= 0 && obs.timeMs < state.prevTimeMs) {
      resetRuntimeState();
    }

    // Fallback if decide() was called before reset(soc)
    if (state.clusterProfiles.size === 0) {
      buildClusterProfilesFromObs(obs.clusters);
      if (!state.workPriorSeeded) seedWorkPrior();
    }

    const dtMs = state.prevTimeMs >= 0
      ? Math.max(obs.tickMs || 1, obs.timeMs - state.prevTimeMs)
      : (obs.tickMs || 1);
    const { tCore, headroom, capRatio } = updateThermalAndBudget(obs, dtMs);

    const coreById = new Map();
    const freeCores = new Set();
    const clusterCoreCounts = new Map();
    for (let i = 0; i < obs.cores.length; i++) {
      const c = obs.cores[i];
      coreById.set(c.coreId, c);
      freeCores.add(c.coreId);
      coreAssignments[c.coreId] = null;
      const cid = String(c.clusterId);
      clusterCoreCounts.set(cid, (clusterCoreCounts.get(cid) ?? 0) + 1);
    }

    const obsClusterById = new Map();
    const clusterRoles = new Map();
    const clusterAssigned = new Map();
    const clusterPlanFreq = new Map();
    const clusterBgCapFreq = new Map();
    const clusterLegalOpps = new Map();

    for (let i = 0; i < obs.clusters.length; i++) {
      const oc = obs.clusters[i];
      const cid = String(oc.id);
      obsClusterById.set(cid, oc);
      clusterRoles.set(cid, { frame: 0, burst: 0, io: 0, bg: 0 });
      clusterAssigned.set(cid, []);
      const prof = state.clusterProfiles.get(cid);
      const legal = prof ? getLegalOppsMhz(prof, oc.maxAllowedFreqMhz) : sortedUniqueNums(oc.oppsMhz);
      clusterLegalOpps.set(cid, legal.length > 0 ? legal : [0]);
    }

    const tasks = Array.isArray(obs.tasks) ? obs.tasks : [];
    updateTaskAndFrameTracking(obs, obsClusterById);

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

    // Priority ordering
    critTasks.sort((a, b) => {
      const da = isFiniteNum(a.deadlineMs) ? a.deadlineMs : a.arrivalMs + state.estFrameBudgetMs;
      const db = isFiniteNum(b.deadlineMs) ? b.deadlineMs : b.arrivalMs + state.estFrameBudgetMs;
      if (Math.abs(da - db) > 0.01) return da - db;
      if (a.kind !== b.kind) {
        if (a.kind === 'ui_frame') return -1;
        if (b.kind === 'ui_frame') return 1;
      }
      return a.priority - b.priority || b.runnableMs - a.runnableMs;
    });

    burstTasks.sort((a, b) => {
      const aHasDl = isFiniteNum(a.deadlineMs);
      const bHasDl = isFiniteNum(b.deadlineMs);
      if (aHasDl && bHasDl && Math.abs(a.deadlineMs - b.deadlineMs) > 0.01) {
        return a.deadlineMs - b.deadlineMs;
      }
      if (aHasDl !== bHasDl) return aHasDl ? -1 : 1;
      const waitA = Math.max(0, obs.timeMs - a.arrivalMs);
      const waitB = Math.max(0, obs.timeMs - b.arrivalMs);
      if (Math.abs(waitB - waitA) > 1.5) return waitB - waitA;
      return a.priority - b.priority || a.id - b.id;
    });

    ioTasks.sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      const sa = (a.ioWaitRatio ?? 0) * 6 + Math.max(0, a.runnableMs - a.runtimeMs);
      const sb = (b.ioWaitRatio ?? 0) * 6 + Math.max(0, b.runnableMs - b.runtimeMs);
      return Math.abs(sb - sa) > 0.5 ? sb - sa : a.id - b.id;
    });

    // Background sort: stick to running tasks + gentle aging to prevent starvation
    bgTasks.sort((a, b) => {
      const wasA = a.state === 'running' || state.prevBgRunningIds.has(a.id);
      const wasB = b.state === 'running' || state.prevBgRunningIds.has(b.id);
      const waitA = Math.max(0, a.runnableMs - a.runtimeMs);
      const waitB = Math.max(0, b.runnableMs - b.runtimeMs);
      const sa = (wasA ? 16 : 0) + Math.min(waitA, 32) - a.priority * 0.2;
      const sb = (wasB ? 16 : 0) + Math.min(waitB, 32) - b.priority * 0.2;
      return Math.abs(sb - sa) > 0.5 ? sb - sa : a.id - b.id;
    });

    const usedTasks = new Set();
    const nextAssigned = new Map();
    const nextBgIds = new Set();
    const critRescueByCluster = new Map();

    function assign(core, task, role) {
      if (!core || !task || !freeCores.has(core.coreId) || usedTasks.has(task.id)) return false;
      coreAssignments[core.coreId] = task.id;
      freeCores.delete(core.coreId);
      usedTasks.add(task.id);
      const cid = String(core.clusterId);
      clusterRoles.get(cid)[role] += 1;
      clusterAssigned.get(cid).push({ task, role });
      nextAssigned.set(task.id, { coreId: core.coreId, clusterId: cid, role });
      if (role === 'bg') nextBgIds.add(task.id);
      return true;
    }

    // Phase A: Frame-critical (UI -> RenderThread)
    for (let i = 0; i < critTasks.length && freeCores.size > 0; i++) {
      const t = critTasks[i];
      const need = estimateCriticalNeed(t, obs, activeRenderFrameIds);
      const pick = pickCoreForCritical(
        t,
        need,
        freeCores,
        coreById,
        obsClusterById,
        clusterRoles,
        clusterPlanFreq,
        tCore
      );
      if (pick && assign(pick.core, t, 'frame')) {
        const cid = String(pick.core.clusterId);
        state.lastFrameClusterId = cid;
        state.lastFrameCoreId = pick.core.coreId;
        state.lastFrameActiveMs = obs.timeMs;
        if (t.kind === 'render_frame') state.lastRenderCoreById = pick.core.coreId;
        const prev = clusterPlanFreq.get(cid);
        if (!prev || pick.targetFreq > prev) clusterPlanFreq.set(cid, pick.targetFreq);
        if (need.isRescue) critRescueByCluster.set(cid, true);
      }
    }

    // Phase B: Interactive bursts (strictly ahead of io_worker and bg_compute)
    for (let i = 0; i < burstTasks.length && freeCores.size > 0; i++) {
      const t = burstTasks[i];
      const core = pickCoreForBurst(
        t,
        freeCores,
        coreById,
        obsClusterById,
        clusterRoles,
        clusterPlanFreq,
        tCore,
        headroom
      );
      if (core && assign(core, t, 'burst')) {
        const cid = String(core.clusterId);
        const prof = state.clusterProfiles.get(cid);
        const legal = clusterLegalOpps.get(cid);
        if (prof && legal) {
          const age = Math.max(0, obs.timeMs - t.arrivalMs);
          const u = Math.max(t.ewmaUtil ?? 0, t.recentWindowDemand ?? 0) / 1024;
          let urg = 0.58 + clamp(age / 12, 0, 0.35) + u * 0.12;
          if (isFiniteNum(t.deadlineMs)) {
            const left = t.deadlineMs - obs.timeMs;
            if (left <= 4) urg = 1.0;
            else if (left <= 8) urg = Math.max(urg, 0.85);
          }
          let frac = clamp(urg, 0.52, 0.96);
          if (headroom < 0.25) frac = Math.min(frac, 0.72);
          else if (headroom < 0.40) frac = Math.min(frac, 0.82);
          const desiredMhz = ceilVal(legal, prof.maxFreqMhz * frac);
          const prev = clusterPlanFreq.get(cid);
          if (!prev || desiredMhz > prev) clusterPlanFreq.set(cid, desiredMhz);
        }
      }
    }

    // Compute exact remaining thermal power budget (mW) after idle baseline + frame + burst
    let baseIdleTotalMw = 0;
    let highPrioIncMw = 0;
    if (state.hasExactPower && state.hasExactThermal) {
      for (let i = 0; i < obs.clusters.length; i++) {
        const cid = String(obs.clusters[i].id);
        const prof = state.clusterProfiles.get(cid);
        if (!prof) continue;
        const cCount = clusterCoreCounts.get(cid) ?? prof.coreCount;
        const idlePerCore = coreIdlePowerMw(prof, tCore);
        baseIdleTotalMw += cCount * idlePerCore;

        const assignedList = clusterAssigned.get(cid);
        if (assignedList.length > 0) {
          const freq = clusterPlanFreq.get(cid) ?? clusterLegalOpps.get(cid)[0];
          const actPerCore = coreActivePowerMw(prof, freq, tCore);
          highPrioIncMw += assignedList.length * Math.max(0, actPerCore - idlePerCore);
        }
      }
    }
    let remBudgetMw = state.smoothedBudgetMw - (baseIdleTotalMw + highPrioIncMw);

    // Helper: pick efficiency-ranked free core isolated from boosted frame/burst rails
    const effRank = new Map();
    for (let i = 0; i < state.clustersByEff.length; i++) {
      effRank.set(state.clustersByEff[i].id, i);
    }
    const multiCluster = obs.clusters.length >= 2;
    const allowBgBoost = headroom > 0.48 && capRatio >= 0.99 && state.thermalPressure < 0.35;

    function pickBestLowPrioCore(task, allowHighCluster) {
      const prefCoreId = task.prevCoreId;
      const prefClusterId = prefCoreId !== null && coreById.has(prefCoreId)
        ? String(coreById.get(prefCoreId).clusterId)
        : null;
      const fastestId = state.clustersByPerf[0]?.id ?? null;

      let bestCore = null;
      let bestScore = Infinity;

      for (const cid of freeCores) {
        const core = coreById.get(cid);
        const cId = String(core.clusterId);
        const prof = state.clusterProfiles.get(cId);
        if (!prof) continue;
        const roles = clusterRoles.get(cId);

        // Strict DVFS isolation: keep io/bg off clusters actively running frame or burst
        if (multiCluster && (roles.frame > 0 || roles.burst > 0)) continue;
        if (!allowHighCluster && multiCluster && cId === fastestId) continue;

        const rank = effRank.get(cId) ?? 0;
        let score = rank * 38;
        if (multiCluster && cId === fastestId) score += 55;
        const migUs = (prefCoreId !== null && cid === prefCoreId)
          ? 0
          : (prefClusterId !== null && cId === prefClusterId ? state.migIntraUs : state.migInterUs);
        score += migUs * 0.25;

        if (score < bestScore) {
          bestScore = score;
          bestCore = core;
        }
      }
      return bestCore;
    }

    // Phase C: I/O workers
    const ioAllowHigh = headroom > 0.45 && state.thermalPressure < 0.40;
    const ioLimit = headroom < 0.08 ? 0 : state.thermalPressure > 0.72 ? 1 : obs.cores.length;
    let ioPlaced = 0;
    for (let i = 0; i < ioTasks.length && freeCores.size > 0 && ioPlaced < ioLimit; i++) {
      const t = ioTasks[i];
      const core = pickBestLowPrioCore(t, ioAllowHigh);
      if (!core) continue;
      const cId = String(core.clusterId);
      const prof = state.clusterProfiles.get(cId);
      const legal = clusterLegalOpps.get(cId);
      const picks = prof ? pickBgOpps(prof, legal, tCore, allowBgBoost) : { minEIdx: 0, sweetIdx: 0 };
      const targetFreq = legal[headroom > 0.35 ? picks.sweetIdx : picks.minEIdx];

      if (state.hasExactPower && state.hasExactThermal && prof) {
        const inc = Math.max(0, coreActivePowerMw(prof, targetFreq, tCore) - coreIdlePowerMw(prof, tCore));
        if (headroom < 0.14 && remBudgetMw < inc) continue;
        if (assign(core, t, 'io')) {
          remBudgetMw -= inc;
          const prev = clusterPlanFreq.get(cId);
          if (!prev || targetFreq > prev) clusterPlanFreq.set(cId, targetFreq);
          ioPlaced++;
        }
      } else if (assign(core, t, 'io')) {
        const prev = clusterPlanFreq.get(cId);
        if (!prev || targetFreq > prev) clusterPlanFreq.set(cId, targetFreq);
        ioPlaced++;
      }
    }

    // Phase D: Background compute (exact RC power-budget packing + Schmitt-trigger hysteresis)
    const bgAllowHigh = headroom > 0.55 && capRatio >= 0.99 && state.thermalPressure < 0.30;
    const emergencyBgStop = headroom < 0.10 || capRatio < 0.76;

    if (!emergencyBgStop) {
      let fallbackBgCap = obs.cores.length;
      if (!state.hasExactThermal || !state.hasExactPower) {
        const p = state.thermalPressure;
        if (p >= 0.78) fallbackBgCap = 0;
        else if (p >= 0.62) fallbackBgCap = 1;
        else if (p >= 0.45) fallbackBgCap = Math.max(1, Math.floor(obs.cores.length * 0.45));
        else if (p >= 0.28) fallbackBgCap = Math.max(1, Math.floor(obs.cores.length * 0.75));
      }

      let bgPlaced = 0;
      for (let i = 0; i < bgTasks.length && freeCores.size > 0 && bgPlaced < fallbackBgCap; i++) {
        const t = bgTasks[i];
        const core = pickBestLowPrioCore(t, bgAllowHigh);
        if (!core) continue;
        const cId = String(core.clusterId);
        const prof = state.clusterProfiles.get(cId);
        const legal = clusterLegalOpps.get(cId);
        if (!prof || !legal) continue;

        const picks = pickBgOpps(prof, legal, tCore, allowBgBoost);
        const capPrev = clusterBgCapFreq.get(cId);
        const preferredIdx = capPrev !== undefined
          ? Math.min(picks.sweetIdx, Math.max(0, legal.indexOf(capPrev)))
          : picks.sweetIdx;

        if (state.hasExactPower && state.hasExactThermal) {
          const wasRunning = t.state === 'running' || state.prevBgRunningIds.has(t.id);
          if (!wasRunning && obs.timeMs < state.bgAdmitCooldownUntilMs && remBudgetMw < 800) {
            continue;
          }
          const idleP = coreIdlePowerMw(prof, tCore);
          const hystFactor = wasRunning ? 0.72 : 1.15;
          let chosenIdx = -1;

          // Step down toward minOpp if needed before shedding the bg core entirely
          for (let idx = preferredIdx; idx >= 0; idx--) {
            const f = legal[idx];
            const inc = Math.max(0, coreActivePowerMw(prof, f, tCore) - idleP);
            const uplift = (clusterAssigned.get(cId).length > 0 && clusterPlanFreq.has(cId) && f > clusterPlanFreq.get(cId))
              ? clusterAssigned.get(cId).length * Math.max(0, coreActivePowerMw(prof, f, tCore) - coreActivePowerMw(prof, clusterPlanFreq.get(cId), tCore))
              : 0;
            if (remBudgetMw >= (inc + uplift) * hystFactor) {
              chosenIdx = idx;
              break;
            }
          }

          if (chosenIdx < 0) {
            state.bgAdmitCooldownUntilMs = obs.timeMs + 14;
            continue;
          }

          const chosenFreq = legal[chosenIdx];
          const incCost = Math.max(0, coreActivePowerMw(prof, chosenFreq, tCore) - idleP);
          if (assign(core, t, 'bg')) {
            remBudgetMw -= incCost;
            clusterBgCapFreq.set(cId, chosenFreq);
            const prev = clusterPlanFreq.get(cId);
            if (!prev || chosenFreq > prev) clusterPlanFreq.set(cId, chosenFreq);
            bgPlaced++;
          }
        } else {
          const chosenFreq = legal[headroom < 0.35 ? 0 : preferredIdx];
          if (assign(core, t, 'bg')) {
            clusterBgCapFreq.set(cId, chosenFreq);
            const prev = clusterPlanFreq.get(cId);
            if (!prev || chosenFreq > prev) clusterPlanFreq.set(cId, chosenFreq);
            bgPlaced++;
          }
        }
      }
    }

    // Final per-cluster DVFS selection (strictly legal OPP <= maxAllowedFreqMhz)
    for (let i = 0; i < obs.clusters.length; i++) {
      const oc = obs.clusters[i];
      const cid = String(oc.id);
      const prof = state.clusterProfiles.get(cid);
      const legal = clusterLegalOpps.get(cid);
      const minLegal = legal[0];
      const maxLegal = legal[legal.length - 1];
      const assigned = clusterAssigned.get(cid);
      const roles = clusterRoles.get(cid);
      const prevFreq = state.lastClusterFreqMhz.get(cid) ?? (oc.currentFreqMhz || minLegal);
      const downVotesReq = prof ? prof.downVotesNeeded : 2;
      const isRescueCluster = Boolean(critRescueByCluster.get(cid));

      let desiredFreq = minLegal;
      let forceImmediate = false;

      if (assigned.length === 0) {
        // Immediate drop to minOpp eliminates idle_waste & leakage
        desiredFreq = minLegal;
        forceImmediate = true;
      } else if (roles.frame > 0) {
        desiredFreq = clusterPlanFreq.get(cid) ?? maxLegal;
        if (!isRescueCluster && headroom < 0.16 && prof) {
          const softCap = Math.max(
            pickBgOpps(prof, legal, tCore, false).minEFreqMhz,
            prof.maxFreqMhz * clamp(0.55 + headroom * 2.5, 0.55, 0.95)
          );
          desiredFreq = Math.min(desiredFreq, nearestVal(legal, softCap));
        }
        if (isRescueCluster || desiredFreq > prevFreq) forceImmediate = true;
      } else if (roles.burst > 0) {
        desiredFreq = clusterPlanFreq.get(cid) ?? maxLegal;
        if (desiredFreq > prevFreq) forceImmediate = true;
      } else if (roles.bg > 0) {
        const bgCap = clusterBgCapFreq.get(cid);
        const raw = clusterPlanFreq.get(cid) ?? minLegal;
        desiredFreq = bgCap !== undefined ? Math.min(raw, bgCap) : raw;
        if (headroom < 0.18 || capRatio < 0.98) forceImmediate = true;
      } else {
        // io_worker only
        let maxUtil = 0;
        for (let j = 0; j < assigned.length; j++) {
          const t = assigned[j].task;
          const u = (Math.max(t.ewmaUtil ?? 0, t.recentWindowDemand ?? 0) / 1024) * (1 - (t.ioWaitRatio ?? 0) * 0.4);
          if (u > maxUtil) maxUtil = u;
        }
        const upper = clusterPlanFreq.get(cid) ?? minLegal;
        desiredFreq = minLegal + (upper - minLegal) * clamp(maxUtil, 0.25, 1.0);
      }

      const snapped = nearestVal(legal, clamp(desiredFreq, minLegal, maxLegal));
      const clampedPrev = nearestVal(legal, clamp(prevFreq, minLegal, maxLegal));
      let chosen = snapped;

      // DVFS transition-cost-aware hysteresis on downward steps
      if (!forceImmediate && snapped < clampedPrev && headroom >= 0.18 && capRatio >= 0.99) {
        const votes = (state.downVoteCount.get(cid) ?? 0) + 1;
        state.downVoteCount.set(cid, votes);
        if (votes < downVotesReq) chosen = clampedPrev;
        else state.downVoteCount.set(cid, 0);
      } else {
        state.downVoteCount.set(cid, 0);
      }

      // Guarantee exact legal membership
      chosen = nearestVal(legal, clamp(chosen, minLegal, maxLegal));
      clusterFreqMhz[cid] = chosen;
      state.lastClusterFreqMhz.set(cid, chosen);
    }

    state.lastAssigned = nextAssigned;
    state.prevBgRunningIds = nextBgIds;
    state.prevTimeMs = obs.timeMs;
    return { coreAssignments, clusterFreqMhz };
  }

  return { reset, decide };
})();

function reset(soc) {
  __CSB.reset(soc);
}

function decide(obs) {
  return __CSB.decide(obs);
}
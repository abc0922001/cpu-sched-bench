import type { SoCProfile } from '../sim/types';
import { appleA20Pro } from './apple-a20-pro';
import { snapdragon8sGen3 } from './snapdragon-8s-gen3';
import { googleTensorG5 } from './tensor-g5';

export const PHASE1_SOCS: readonly SoCProfile[] = [
  googleTensorG5,
  snapdragon8sGen3,
  appleA20Pro,
];

export function getSoCById(id: string): SoCProfile {
  const found = PHASE1_SOCS.find((s) => s.id === id);
  return found ?? googleTensorG5;
}

export function validateSoCProfile(soc: SoCProfile): string[] {
  const errors: string[] = [];
  if (soc.clusters.length === 0) {
    errors.push(`${soc.id}: must have at least one cluster`);
  }
  for (const cl of soc.clusters) {
    if (cl.coreCount <= 0) {
      errors.push(`${soc.id}/${cl.id}: coreCount must be > 0`);
    }
    if (cl.opps.length < 2) {
      errors.push(`${soc.id}/${cl.id}: must have >= 2 OPP steps`);
    }
    for (let i = 1; i < cl.opps.length; i += 1) {
      const prev = cl.opps[i - 1]!;
      const cur = cl.opps[i]!;
      if (cur.freqMhz <= prev.freqMhz) {
        errors.push(`${soc.id}/${cl.id}: OPP freqMhz must be strictly increasing`);
      }
      if (cur.dynamicPowerMw <= prev.dynamicPowerMw) {
        errors.push(`${soc.id}/${cl.id}: OPP dynamicPowerMw must be strictly increasing`);
      }
      if (cur.capacity <= prev.capacity) {
        errors.push(`${soc.id}/${cl.id}: OPP capacity must be strictly increasing`);
      }
    }
  }
  if (soc.provenance.length === 0) {
    errors.push(`${soc.id}: provenance must not be empty`);
  }
  for (const p of soc.provenance) {
    if (!p.field || !p.source || !p.verifiedAt || !p.approximationNote) {
      errors.push(`${soc.id}: provenance entry missing required text fields`);
    }
    if (p.confidence === 'high' && (!p.sourceUrl || !/^https?:\/\//.test(p.sourceUrl))) {
      errors.push(`${soc.id}: high-confidence provenance must provide an exact sourceUrl`);
    }
  }
  if (
    soc.thermal.cCoreJPerK <= 0 ||
    soc.thermal.cSkinJPerK <= 0 ||
    soc.thermal.rCoreToSkinKPerW <= 0 ||
    soc.thermal.rSkinToEnvNomKPerW <= 0
  ) {
    errors.push(`${soc.id}: thermal RC constants must be positive`);
  }
  return errors;
}

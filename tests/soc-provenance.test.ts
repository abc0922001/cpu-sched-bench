import { describe, expect, it } from 'vitest';
import { PHASE1_SOCS, validateSoCProfile } from '../src/socs/registry';

describe('Phase 1 SoC profiles and provenance integrity', () => {
  it('has exactly 3 representative SoCs with valid OPP monotonicity and provenance rules', () => {
    expect(PHASE1_SOCS.length).toBe(3);
    for (const soc of PHASE1_SOCS) {
      const errors = validateSoCProfile(soc);
      expect(errors, `${soc.id} validation errors: ${errors.join('; ')}`).toEqual([]);

      // high confidence entries must have exact sourceUrl
      for (const p of soc.provenance) {
        if (p.confidence === 'high') {
          expect(p.sourceUrl).toMatch(/^https?:\/\/.+\/.+/);
        }
      }
    }
  });
});

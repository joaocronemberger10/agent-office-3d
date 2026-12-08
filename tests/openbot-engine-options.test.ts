import { describe, expect, it } from 'vitest';
import { engineOptionsFrom } from '../server/index.ts';

describe('engineOptionsFrom', () => {
  it('reads known numeric options from the config', () => {
    expect(engineOptionsFrom({ engineOptions: { inactiveRemoveMs: 0, staleWorkingMs: 60000 } })).toEqual({
      inactiveRemoveMs: 0,
      staleWorkingMs: 60000,
    });
  });

  it('ignores anything that is not a sane number', () => {
    const out = engineOptionsFrom({
      engineOptions: { inactiveRemoveMs: 'nunca', staleWorkingMs: -1, maxActivity: Number.NaN, deskCount: 99 },
    });
    expect(out).toBeUndefined();
  });

  it('is undefined when the config says nothing', () => {
    for (const cfg of [null, undefined, {}, { engineOptions: null }, { engineOptions: [] }, 'x']) {
      expect(engineOptionsFrom(cfg)).toBeUndefined();
    }
  });
});

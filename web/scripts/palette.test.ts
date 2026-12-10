import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { contrast, distance, hexToRgb, measure, readTokens } from './palette.ts';

const css = readFileSync(new URL('../src/styles/tokens.css', import.meta.url), 'utf8');
const tokens = readTokens(css);

/** Smallest pair distances allowed. The dark set trades a little separation for calm house colors free of blue; see the README. */
const FLOORS = { light: { normal: 13, cvd: 11 }, dark: { normal: 10.5, cvd: 8.5 } } as const;

describe('the agent colors', () => {
  it('give the first three agents, the house bots, white labels in the light theme', () => {
    for (let i = 0; i < 3; i++) expect(contrast(hexToRgb(tokens.light.agents[i] ?? ''), hexToRgb('#ffffff'))).toBeGreaterThanOrEqual(4.5);
  });

  for (const [name, theme] of Object.entries(tokens)) {
    const m = measure(theme);
    const floor = FLOORS[name as keyof typeof FLOORS];
    it(`stay apart in the ${name} theme, for normal vision and for protanopia and deuteranopia`, () => {
      expect(m.normal).toBeGreaterThan(floor.normal);
      expect(m.protanopia).toBeGreaterThan(floor.cvd);
      expect(m.deuteranopia).toBeGreaterThan(floor.cvd);
    });
    it(`never look like the accent in the ${name} theme`, () => {
      expect(m.accent).toBeGreaterThan(18);
    });
    it(`carry a readable label in the ${name} theme`, () => {
      expect(m.label).toBeGreaterThanOrEqual(4.4);
    });
  }
});

describe('the measures', () => {
  it('put white and black far apart and a color at no distance from itself', () => {
    expect(distance(hexToRgb('#ffffff'), hexToRgb('#000000'))).toBeCloseTo(100, 0);
    expect(distance(hexToRgb('#1d537b'), hexToRgb('#1d537b'))).toBe(0);
    expect(contrast(hexToRgb('#ffffff'), hexToRgb('#000000'))).toBeCloseTo(21, 5);
  });
  it('read one accent, set once', () => {
    expect(css.match(/--accent:\s*#/g)).toHaveLength(1);
    expect(tokens.dark.accent).toBe(tokens.light.accent);
  });
});

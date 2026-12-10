/**
 * Measures the agent colors in src/styles/tokens.css.
 *
 *   node scripts/palette.ts
 *
 * Prints, for each theme, the smallest distance between any two of the eight
 * agent colors (OKLab, times 100) for normal vision and under simulated
 * protanopia and deuteranopia (Machado, Oliveira and Fernandes 2009,
 * severity 1), the smallest distance to the accent, and the contrast of each
 * color with the label drawn on it. The colors themselves were found by a
 * random search over OKLCH that kept clear of the accent's hue; this script
 * is how they are checked, and src/styles/palette.test.ts holds them to it.
 */

import { readFileSync } from 'node:fs';

export type Rgb = [number, number, number];

export function hexToRgb(hex: string): Rgb {
  const clean = hex.replace('#', '');
  const full = clean.length === 3 ? [...clean].map((c) => c + c).join('') : clean;
  return [0, 2, 4].map((at) => parseInt(full.slice(at, at + 2), 16) / 255) as Rgb;
}

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toGamma = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
const clamp = (c: number) => Math.min(1, Math.max(0, c));

export function oklab(rgb: Rgb): Rgb {
  const [r, g, b] = rgb.map(toLinear) as Rgb;
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

type Matrix = [Rgb, Rgb, Rgb];
const PROTANOPIA: Matrix = [
  [0.152286, 1.052583, -0.204868],
  [0.114503, 0.786281, 0.099216],
  [-0.003882, -0.048116, 1.051998],
];
const DEUTERANOPIA: Matrix = [
  [0.367322, 0.860646, -0.227968],
  [0.280085, 0.672501, 0.047413],
  [-0.01182, 0.04294, 0.968881],
];

export function simulate(rgb: Rgb, matrix: Matrix): Rgb {
  const [r, g, b] = rgb.map(toLinear) as Rgb;
  return matrix.map((row) => toGamma(clamp(row[0] * r + row[1] * g + row[2] * b))) as Rgb;
}

export function distance(a: Rgb, b: Rgb): number {
  const [x, y] = [oklab(a), oklab(b)];
  return 100 * Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
}

export function contrast(a: Rgb, b: Rgb): number {
  const lum = (rgb: Rgb) => {
    const [r, g, bl] = rgb.map(toLinear) as Rgb;
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((p, q) => q - p) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

function smallestPair(colors: Rgb[], view: (rgb: Rgb) => Rgb = (rgb) => rgb): number {
  let least = Infinity;
  colors.forEach((a, i) => {
    for (const b of colors.slice(i + 1)) least = Math.min(least, distance(view(a), view(b)));
  });
  return least;
}

export interface ThemeColors {
  agents: string[];
  onAgents: string[];
  accent: string;
}

/** Reads the agent colors of the light (`:root`) and dark blocks of tokens.css. */
export function readTokens(css: string): { light: ThemeColors; dark: ThemeColors } {
  const [lightBlock = '', darkBlock = ''] = css.split(":root[data-theme='dark']");
  const read = (block: string, name: string) => block.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{3,6})`))?.[1];
  const theme = (block: string, fallback?: ThemeColors): ThemeColors => ({
    agents: Array.from({ length: 8 }, (_, i) => read(block, `agent-${i}`) ?? fallback?.agents[i] ?? ''),
    onAgents: Array.from({ length: 8 }, (_, i) => read(block, `on-agent-${i}`) ?? fallback?.onAgents[i] ?? ''),
    accent: read(block, 'accent') ?? fallback?.accent ?? '',
  });
  const light = theme(lightBlock);
  return { light, dark: theme(darkBlock, light) };
}

export interface Measures {
  normal: number;
  protanopia: number;
  deuteranopia: number;
  /** Smallest distance from any agent color to the accent. */
  accent: number;
  /** Smallest contrast between an agent color and the label drawn on it. */
  label: number;
}

export function measure(theme: ThemeColors): Measures {
  const colors = theme.agents.map(hexToRgb);
  const accent = hexToRgb(theme.accent);
  return {
    normal: smallestPair(colors),
    protanopia: smallestPair(colors, (rgb) => simulate(rgb, PROTANOPIA)),
    deuteranopia: smallestPair(colors, (rgb) => simulate(rgb, DEUTERANOPIA)),
    accent: Math.min(...colors.map((rgb) => distance(rgb, accent))),
    label: Math.min(...colors.map((rgb, i) => contrast(rgb, hexToRgb(theme.onAgents[i] ?? '#ffffff')))),
  };
}

if (import.meta.main) {
  const css = readFileSync(new URL('../src/styles/tokens.css', import.meta.url), 'utf8');
  const tokens = readTokens(css);
  for (const [name, theme] of Object.entries(tokens)) {
    const m = measure(theme);
    console.log(
      `${name}: normal ${m.normal.toFixed(1)}, protanopia ${m.protanopia.toFixed(1)}, deuteranopia ${m.deuteranopia.toFixed(1)}, to the accent ${m.accent.toFixed(1)}, label contrast ${m.label.toFixed(2)}`,
    );
  }
}

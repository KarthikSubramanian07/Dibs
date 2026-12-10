import type { CSSProperties } from 'react';

/** Number of colors in the agent palette. */
export const AGENT_COLORS = 8;

/** The color index of the agent the visitor is, or follows: drawn in the accent, never in an agent color. */
export const YOU = -1;

/** CSS color of an agent by its color index, or the accent for `YOU`. */
export function agentColor(index: number): string {
  if (index === YOU) return 'var(--accent)';
  return `var(--agent-${((index % AGENT_COLORS) + AGENT_COLORS) % AGENT_COLORS})`;
}

/** Color for text set on top of the agent's color. */
export function onAgentColor(index: number): string {
  if (index === YOU) return '#ffffff';
  return `var(--on-agent-${((index % AGENT_COLORS) + AGENT_COLORS) % AGENT_COLORS})`;
}

/**
 * The short label printed on an agent's blocks: the number at the end of its
 * name ("agent-3" gives "3"), or its first letter. Color alone never
 * identifies an agent; this label always rides with it.
 */
export function agentGlyph(name: string): string {
  const digits = /(\d+)\D*$/.exec(name)?.[1];
  if (digits) return digits.length > 2 ? digits.slice(-2) : digits;
  // "house-ada" gives "A": the last part of the name tells the bots apart.
  const last = name.split(/[-_.]/).filter(Boolean).at(-1) ?? name;
  return last.slice(0, 1).toUpperCase();
}

/** A small tag in the agent's color carrying its glyph. */
export function AgentTag({ name, color }: { name: string; color: number }) {
  const style = { '--tag': agentColor(color), '--on-tag': onAgentColor(color) } as CSSProperties;
  return (
    <span className="tag" style={style} title={name}>
      {agentGlyph(name)}
    </span>
  );
}

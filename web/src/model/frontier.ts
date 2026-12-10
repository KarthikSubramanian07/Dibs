/**
 * Readers for the scaling model's result files under results/model/: the
 * fits of three laws to published multi-agent speedup curves, and the
 * summary that compares them. The files are written by model/dibs_model; this
 * module only checks their shape and derives what the pages draw.
 */

export interface FitInterval {
  lo: number;
  hi: number;
  verdict: string;
  estimate: number;
}

export interface LawFit {
  single: number;
  sigma: number;
  kappa: number;
  fitted?: number[];
  peak_agents?: number;
  intervals?: Record<string, FitInterval>;
}

export interface FrontierCurve {
  curve: string;
  task: string;
  model: string;
  agents: number[];
  speedup: number[];
  cost_usd?: number[];
  laws: Partial<Record<'amdahl' | 'usl' | 'collision', LawFit>>;
}

export interface HeldOutScore {
  rmse_log: number;
  median_abs_pct: number;
  worst_abs_pct: number;
}

export interface FrontierSource {
  title?: string;
  publisher?: string;
  published?: string;
  url?: string;
  quantity?: string;
}

export interface ModelProvenance {
  command?: string;
  working_directory?: string;
  date_utc?: string;
  repo_commit?: string;
  data?: { path?: string; source?: FrontierSource };
}

export interface FrontierFits {
  schema: 'dibs-model/frontier-fits/v1';
  note?: string;
  provenance?: ModelProvenance;
  curves: FrontierCurve[];
  held_out?: { train_sizes?: number[]; target?: number; summary?: Record<string, HeldOutScore> };
}

export interface ModelSummary {
  schema: 'dibs-model/summary/v1';
  provenance?: ModelProvenance;
  data?: { points?: number; curves?: number; tasks?: string[]; models?: string[]; team_sizes?: number[]; runs_per_point?: number };
  held_out_N32?: Record<string, HeldOutScore>;
  cost?: {
    team_configurations?: number;
    team_configurations_that_beat_solo?: number;
    team_configurations_cheaper_per_unit_gain_than_solo?: number;
    team_configurations_cheaper_per_x_than_solo?: number;
  };
  prediction?: { label?: string; question?: string; status?: string; expected_input?: string };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numbers(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'number' && Number.isFinite(item));
}

function isCurve(value: unknown): value is FrontierCurve {
  return (
    isRecord(value) &&
    typeof value['curve'] === 'string' &&
    typeof value['task'] === 'string' &&
    typeof value['model'] === 'string' &&
    numbers(value['agents']) &&
    numbers(value['speedup']) &&
    value['agents'].length === value['speedup'].length &&
    isRecord(value['laws'])
  );
}

export function isFits(value: unknown): value is FrontierFits {
  return isRecord(value) && value['schema'] === 'dibs-model/frontier-fits/v1' && Array.isArray(value['curves']) && value['curves'].every(isCurve);
}

export function isSummary(value: unknown): value is ModelSummary {
  return isRecord(value) && value['schema'] === 'dibs-model/summary/v1';
}

/**
 * A curve's published points as speedup over one agent: each speedup divided
 * by the curve's own one-agent speedup. Null when the curve has no one-agent
 * point to divide by.
 */
export function overOneAgent(curve: FrontierCurve): { agents: number; speedup: number }[] | null {
  const solo = curve.speedup[curve.agents.indexOf(1)];
  if (solo === undefined || solo <= 0) return null;
  return curve.agents.map((agents, index) => ({ agents, speedup: (curve.speedup[index] ?? 0) / solo }));
}

export const PREDICTORS: Record<string, string> = {
  amdahl: "Amdahl's law",
  usl: 'Universal Scalability Law',
  collision: 'Collision law, fitted jointly',
  carry_forward: 'Repeat the 16-agent value',
};

/** Held-out scores, best (lowest log error) first. */
export function rankHeldOut(scores: Record<string, HeldOutScore>): Array<{ id: string; name: string; score: HeldOutScore }> {
  return Object.entries(scores)
    .filter(([, score]) => isRecord(score) && typeof score.rmse_log === 'number')
    .map(([id, score]) => ({ id, name: PREDICTORS[id] ?? id, score }))
    .sort((a, b) => a.score.rmse_log - b.score.rmse_log);
}

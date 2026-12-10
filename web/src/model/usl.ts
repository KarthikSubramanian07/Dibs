/**
 * The scaling model behind the Model view: the Universal Scalability Law.
 *
 *   speedup(N) = N / (1 + sigma * (N - 1) + kappa * N * (N - 1))
 *
 * N agents would do N times the work of one if they never got in each
 * other's way. Two things get in the way:
 *
 * - contention (sigma): the share of the work that can only happen one at a
 *   time, such as waiting for the gate or for a function someone else holds.
 *   It bends the curve toward a ceiling of 1 / sigma.
 * - coupling (kappa): what every pair of agents pays to stay consistent with
 *   each other, such as resolving a conflict or redoing work after someone
 *   else's change lands. There are N * (N - 1) / 2 pairs, so this term grows
 *   with the square of N and eventually makes more agents slower, not faster.
 */

export interface Usl {
  /** Contention, from 0 to 1. */
  sigma: number;
  /** Coupling, 0 or more. */
  kappa: number;
}

/** Speedup of `agents` agents over one. */
export function speedup(agents: number, { sigma, kappa }: Usl): number {
  if (agents <= 0) return 0;
  return agents / (1 + sigma * (agents - 1) + kappa * agents * (agents - 1));
}

/**
 * The number of agents at which speedup is highest. With no coupling the
 * curve never turns down and there is no peak, which is reported as Infinity.
 */
export function peakAgents({ sigma, kappa }: Usl): number {
  if (kappa <= 0) return Number.POSITIVE_INFINITY;
  if (sigma >= 1) return 1;
  return Math.max(1, Math.sqrt((1 - sigma) / kappa));
}

/** The highest speedup the model allows: at the peak, or the ceiling 1 / sigma when there is no peak. */
export function peakSpeedup(usl: Usl): number {
  const peak = peakAgents(usl);
  if (Number.isFinite(peak)) return speedup(peak, usl);
  return usl.sigma > 0 ? 1 / usl.sigma : Number.POSITIVE_INFINITY;
}

/** The best whole number of agents up to `limit`. */
export function bestWholeTeam(usl: Usl, limit: number): { agents: number; speedup: number } {
  const peak = peakAgents(usl);
  const candidates = Number.isFinite(peak) ? [Math.floor(peak), Math.ceil(peak)] : [limit];
  let best = { agents: 1, speedup: 1 };
  for (const candidate of candidates) {
    const agents = Math.max(1, Math.min(limit, candidate));
    const value = speedup(agents, usl);
    if (value > best.speedup) best = { agents, speedup: value };
  }
  return best;
}

/** The curve sampled at every whole number of agents from 1 to `limit`. */
export function curve(usl: Usl, limit: number): Array<{ x: number; y: number }> {
  const points: Array<{ x: number; y: number }> = [];
  for (let agents = 1; agents <= limit; agents += 1) points.push({ x: agents, y: speedup(agents, usl) });
  return points;
}

/**
 * The slot for the task overlap experiment: how much the benchmark's
 * workloads overlap on each of four tasks. It shows the experiment's own
 * verdict once results/tasksurface/summary.json exists, and says it is
 * pending until then.
 */

import type { TaskSurfaceDigest } from '../../data/replay';
import { MEASURED } from '../../data/load';
import { REPO_URL } from '../../site';

export function TaskSurface({ digest, listed }: { digest: TaskSurfaceDigest | null; listed: boolean }) {
  const prereg = digest?.prereg_recorded_at ? digest.prereg_recorded_at.slice(0, 10) : null;
  if (digest?.verdict) {
    return (
      <div className="surface">
        <p className="label">Result</p>
        <p className="surface__verdict">The preregistered test {digest.verdict}.</p>
        {digest.one_line && <p className="surface__line">{digest.one_line}</p>}
        <p className="surface__file">
          In the experiment's own words, from{' '}
          <a href={`${MEASURED}/tasksurface/digest.json`}>
            <code>results/tasksurface/summary.json</code>
          </a>
          {prereg && `, against a plan preregistered on ${prereg}`}. <a href={`${REPO_URL}/tree/main/experiments/tasksurface`}>The experiment</a>.
        </p>
      </div>
    );
  }
  return (
    <div className="pending" aria-busy={!listed}>
      <p className="pending__title">Being measured</p>
      <p>
        A separate experiment is measuring how much the benchmark's workloads overlap on each of four tasks: whether the work on a task can be split
        between agents without two of them needing the same function.
        {prereg ? ` Its plan was preregistered on ${prereg}.` : ''} The result appears here when <code>results/tasksurface/summary.json</code> exists
        and the site is rebuilt. No number is shown until then.
      </p>
    </div>
  );
}

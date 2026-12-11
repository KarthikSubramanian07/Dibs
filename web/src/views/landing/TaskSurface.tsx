/**
 * The slot for the task overlap experiment: how much the benchmark's
 * workloads overlap on each of four tasks. It shows the experiment's own
 * verdict once results/tasksurface/summary.json exists, and says it is
 * pending until then.
 */

import type { TaskSurfaceDigest, TaskSurfaceTask } from '../../data/replay';
import { MEASURED } from '../../data/load';
import { formatExact } from '../../format';
import { REPO_URL } from '../../site';

export function TaskSurface({ digest, listed }: { digest: TaskSurfaceDigest | null; listed: boolean }) {
  const prereg = digest?.prereg_recorded_at ? digest.prereg_recorded_at.slice(0, 10) : null;
  if (digest?.verdict) {
    return (
      <div className="surface">
        <p className="label">Result</p>
        <p className="surface__verdict">The preregistered test {digest.verdict}.</p>
        {digest.one_line && <p className="surface__line">{digest.one_line}</p>}
        {digest.tasks.length > 0 && <TaskTable tasks={digest.tasks} />}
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

const TASK_NAMES: Record<string, string> = { git: 'Git', numpy: 'NumPy', sqlite: 'SQLite', sqlglot: 'SQLGlot' };

/** The corrected figure, with the preregistered one beside it when they differ. The file reports both, and so does this. */
function Both({ corrected, preregistered, format }: { corrected: number; preregistered: number; format: (value: number) => string }) {
  return (
    <>
      {format(corrected)}
      {corrected !== preregistered && <small className="surface__prereg">{format(preregistered)} preregistered</small>}
    </>
  );
}

function TaskTable({ tasks }: { tasks: TaskSurfaceTask[] }) {
  const moved = tasks.some((task) => task.after_correction && task.after_correction.surface_functions !== task.surface_functions);
  return (
    <div className="surface__tasks" tabIndex={0} role="group" aria-label="Table, scrolls sideways when it is wider than the screen">
      <table className="surface__table">
        <caption>Each task{moved ? ', after the correction, with the preregistered run beside it where they differ' : ''}</caption>
        <thead>
          <tr>
            <th scope="col">Task</th>
            <th scope="col">Functions agents can edit</th>
            <th scope="col">Team it holds</th>
            <th scope="col">Published speedup, 32 agents</th>
          </tr>
        </thead>
        <tbody>
          {tasks.map((task) => {
            const after = task.after_correction ?? { surface_functions: task.surface_functions, headcount_50: task.headcount_50 };
            return (
              <tr key={task.name}>
                <th scope="row">{TASK_NAMES[task.name] ?? task.name}</th>
                <td className="num">
                  <Both corrected={after.surface_functions} preregistered={task.surface_functions} format={formatExact} />
                </td>
                <td className="num">
                  <Both corrected={after.headcount_50} preregistered={task.headcount_50} format={String} />
                </td>
                <td className="num">{task.published_speedup_32 === null ? '' : `${task.published_speedup_32.toFixed(2)}x`}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="surface__note">
        The team a task holds is the largest one where the chance that two agents need the same function stays at or under one half, with each edit
        touching three functions.
        {moved &&
          ' The correction, made after the run, drops parser artifacts named after reserved words from vendored C++ headers; the file reports it beside the preregistered run, never instead of it.'}
      </p>
    </div>
  );
}

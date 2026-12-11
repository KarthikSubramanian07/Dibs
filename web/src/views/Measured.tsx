/**
 * The measured results, read from the files the experiments write under
 * results/ (copied into the site by scripts/sync-results.ts).
 *
 * The experiments own their file formats and some of them are still being
 * written, so this view knows the shape of a few (the benchmark runs and the
 * scaling model's files) and shows every other file as a fact sheet: its scalar fields, its first table, its
 * provenance and a link to the raw file. A result that has not been produced
 * says "not run yet". Nothing here is ever a stand-in number.
 */

import type { ReactNode } from 'react';

import { Stamp } from '../components/Provenance';
import { MEASURED, useMeasured, useMeasuredIndex } from '../data/load';
import type { ConflictsDigest, FleetDigest, Point, ReplayDigest } from '../data/replay';
import type { BenchResult, MeasuredFile } from '../data/schema';
import { formatCount, formatExact } from '../format';
import { type FrontierFits, type ModelSummary, isFits, isSummary } from '../model/frontier';
import { HeldOut } from './HeldOut';
import { conflictFacts, engineRows, percentOne } from './landing/data';
import './measured.css';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

function isObject(value: Json | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True when a file says of itself that it is generated, not measured. */
export function isSynthetic(data: Json): boolean {
  if (!isObject(data)) return false;
  if (data['synthetic'] === true) return true;
  const provenance = data['provenance'];
  return isObject(provenance) && provenance['kind'] === 'synthetic';
}

const NOTE_KEYS = ['label', 'note', 'about', 'summary', 'description', 'verdict', 'headline'];
const SKIP_KEYS = new Set(['provenance', 'schema', ...NOTE_KEYS]);

function humanKey(key: string): string {
  return key.replaceAll('_', ' ').replaceAll('.', ' / ');
}

function scalarText(value: Json): string | null {
  if (value === null) return null;
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'number') return Number.isInteger(value) ? formatCount(value) : String(Number(value.toPrecision(4)));
  if (typeof value === 'string') return value.length > 90 ? null : value;
  return null;
}

/** Scalar fields of an object, one level of nesting deep, in file order. */
export function facts(data: JsonObject, limit = 14): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const visit = (object: JsonObject, prefix: string, depth: number) => {
    for (const [key, value] of Object.entries(object)) {
      if (out.length >= limit) return;
      if (depth === 0 && SKIP_KEYS.has(key)) continue;
      if (isObject(value)) {
        if (depth === 0) visit(value, `${prefix}${key}.`, 1);
        continue;
      }
      const text = scalarText(value);
      if (text !== null) out.push([`${prefix}${key}`, text]);
    }
  };
  visit(data, '', 0);
  return out;
}

/** The first list of records in an object, at the top or one level down. */
export function firstTable(data: JsonObject): { name: string; rows: JsonObject[]; columns: string[] } | null {
  const candidates: Array<[string, Json]> = Object.entries(data);
  for (const [key, value] of Object.entries(data)) {
    if (isObject(value)) for (const [inner, nested] of Object.entries(value)) candidates.push([`${key}.${inner}`, nested]);
  }
  for (const [name, value] of candidates) {
    if (!Array.isArray(value) || value.length === 0 || !value.every(isObject)) continue;
    const rows = value as JsonObject[];
    const columns: string[] = [];
    for (const row of rows) {
      for (const [key, cell] of Object.entries(row)) {
        if (columns.length >= 6) break;
        if (!columns.includes(key) && (cell === null || typeof cell !== 'object')) columns.push(key);
      }
    }
    if (columns.length > 0) return { name, rows, columns };
  }
  return null;
}

function Notes({ data }: { data: JsonObject }) {
  const notes = NOTE_KEYS.map((key) => data[key]).filter((value): value is string => typeof value === 'string' && value.length > 0);
  if (notes.length === 0) return null;
  return (
    <div className="measured__notes">
      {notes.map((note) => (
        <p key={note}>{note}</p>
      ))}
    </div>
  );
}

function Origin({ data, file }: { data: JsonObject; file: MeasuredFile }) {
  const provenance = isObject(data['provenance']) ? data['provenance'] : data;
  const command = typeof provenance['command'] === 'string' ? provenance['command'] : null;
  const rawCommit = provenance['commit'] ?? provenance['repo_commit'];
  const commit = typeof rawCommit === 'string' ? rawCommit : null;
  return (
    <dl className="measured__origin">
      {command && (
        <div>
          <dt>Command</dt>
          <dd>
            <code>{command}</code>
          </dd>
        </div>
      )}
      {commit && (
        <div>
          <dt>Commit</dt>
          <dd>
            <code>{commit.slice(0, 12)}</code>
          </dd>
        </div>
      )}
      <div>
        <dt>File</dt>
        <dd>
          <a href={`${MEASURED}/${file.path}`}>
            <code>results/{file.path}</code>
          </a>{' '}
          <span className="measured__digest">sha256 {file.sha256.slice(0, 12)}</span>
        </dd>
      </div>
    </dl>
  );
}

/** Any results file, shown as it is. */
function FactSheet({ data, file }: { data: Json; file: MeasuredFile }) {
  if (!isObject(data)) {
    return (
      <p className="measured__notes">
        This file holds a {Array.isArray(data) ? `list of ${data.length}` : 'single value'}. <a href={`${MEASURED}/${file.path}`}>Open it</a>.
      </p>
    );
  }
  const rows = facts(data);
  const table = firstTable(data);
  return (
    <>
      <Notes data={data} />
      {rows.length > 0 && (
        <dl className="measured__facts">
          {rows.map(([key, value]) => (
            <div key={key}>
              <dt>{humanKey(key)}</dt>
              <dd className="num">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {table && (
        <div className="measured__scroll" tabIndex={0} role="group" aria-label="Table, scrolls sideways when it is wider than the screen">
          <table className="measured__table">
            <caption>{humanKey(table.name)}</caption>
            <thead>
              <tr>
                {table.columns.map((column) => (
                  <th key={column} scope="col">
                    {humanKey(column)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.slice(0, 16).map((row, index) => (
                <tr key={index}>
                  {table.columns.map((column) => (
                    <td key={column} className="num">
                      {scalarText(row[column] ?? null) ?? ''}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {table.rows.length > 16 && <p className="measured__more">{table.rows.length - 16} more rows in the file.</p>}
        </div>
      )}
      <Origin data={data} file={file} />
    </>
  );
}

function LoadedFile({ file, render }: { file: MeasuredFile; render: (data: Json) => ReactNode }) {
  const loaded = useMeasured<Json>(file.path);
  if (loaded.status === 'loading') return <div aria-busy="true" className="measured__busy" />;
  if (loaded.status !== 'ok') return <p className="measured__notes">results/{file.path} could not be read.</p>;
  return (
    <>
      {isSynthetic(loaded.data) && (
        <p className="measured__synthetic">
          <Stamp kind="synthetic" flat /> This file says it is generated, not measured.
        </p>
      )}
      {render(loaded.data)}
    </>
  );
}

function benchVerdict(run: BenchResult): { tone: 'good' | 'bad' | 'plain'; text: string } {
  const status = run.score?.status;
  if (typeof status === 'string' && status.length > 0) {
    const good = run.score?.correct === true;
    return { tone: good ? 'good' : status.includes('invalid') ? 'bad' : 'plain', text: `Judge: ${status}` };
  }
  const passed = run.image_check?.public_check_passed;
  if (passed === true) return { tone: 'good', text: 'Public check passed' };
  if (passed === false) return { tone: 'bad', text: 'Public check failed' };
  return { tone: 'plain', text: run.judge_exit_code === 0 ? 'Finished' : `Exit code ${run.judge_exit_code ?? 'unknown'}` };
}

function BenchRun({ data, file }: { data: Json; file: MeasuredFile }) {
  if (!isObject(data)) return <FactSheet data={data} file={file} />;
  const run = data as unknown as BenchResult;
  const verdict = benchVerdict(run);
  const suites = run.image_check?.upstream_suites;
  return (
    <article className="bench">
      <header className="bench__head">
        <p className="bench__name">
          <b>{run.task ?? 'task'}</b> <span className="mono">{run.candidate ?? ''}</span>
        </p>
        <p className={`bench__verdict bench__verdict--${verdict.tone}`}>{verdict.text}</p>
      </header>
      {run.label && <p className="bench__label">{run.label}</p>}
      <dl className="measured__facts">
        {run.mode && (
          <div>
            <dt>mode</dt>
            <dd>{run.mode}</dd>
          </div>
        )}
        {suites && typeof suites.total === 'number' && (
          <div>
            <dt>upstream suites</dt>
            <dd className="num">
              {formatCount(suites.success ?? 0)} of {formatCount(suites.total)} passed, {formatCount(suites.failed ?? 0)} failed, {formatCount(suites.broken ?? 0)}{' '}
              broken
            </dd>
          </div>
        )}
        {typeof run.score?.speedup === 'number' && (
          <div>
            <dt>speedup</dt>
            <dd className="num">{run.score.speedup}x</dd>
          </div>
        )}
        {run.benchmark?.tag && (
          <div>
            <dt>benchmark</dt>
            <dd>{run.benchmark.tag}</dd>
          </div>
        )}
        {run.host?.cpu_model && (
          <div>
            <dt>host</dt>
            <dd>
              {run.host.cpu_model}
              {run.host.logical_cpus ? `, ${run.host.logical_cpus} CPUs` : ''}
            </dd>
          </div>
        )}
        {run.workflow_run?.createdAt && (
          <div>
            <dt>ran</dt>
            <dd>{run.workflow_run.createdAt.replace('T', ' ').replace(/:\d\dZ$/, ' UTC')}</dd>
          </div>
        )}
      </dl>
      <p className="bench__links">
        {run.run_url && <a href={run.run_url}>The run on GitHub Actions</a>}
        <a href={`${MEASURED}/${file.path}`}>
          <code>results/{file.path}</code>
        </a>
      </p>
    </article>
  );
}

function Source({ data }: { data: ModelSummary | FrontierFits }) {
  const source = data.provenance?.data?.source;
  if (!source?.title) return null;
  return (
    <p className="measured__text">
      Fitted to the curves published in{' '}
      {source.url ? <a href={source.url}>{source.title}</a> : source.title}
      {source.publisher ? ` (${source.publisher}${source.published ? `, ${source.published}` : ''})` : ''}.{' '}
      {source.quantity}
    </p>
  );
}

function ModelSummaryView({ data, file }: { data: ModelSummary; file: MeasuredFile }) {
  const cost = data.cost;
  const shape = data.data;
  // The model has named this field two ways; either is read.
  const cheaper = cost?.team_configurations_cheaper_per_unit_gain_than_solo ?? cost?.team_configurations_cheaper_per_x_than_solo;
  return (
    <>
      <Source data={data} />
      <dl className="measured__facts">
        {shape?.points !== undefined && (
          <div>
            <dt>Published points</dt>
            <dd className="num">
              {shape.points} on {shape.curves ?? '?'} curves
            </dd>
          </div>
        )}
        {shape?.runs_per_point !== undefined && (
          <div>
            <dt>Runs per point</dt>
            <dd className="num">{shape.runs_per_point}</dd>
          </div>
        )}
        {cost?.team_configurations !== undefined && cost.team_configurations_that_beat_solo !== undefined && (
          <div>
            <dt>Teams faster than one agent</dt>
            <dd className="num">
              {cost.team_configurations_that_beat_solo} of {cost.team_configurations}
            </dd>
          </div>
        )}
        {cost?.team_configurations !== undefined && cheaper !== undefined && (
          <div>
            <dt>Teams cheaper per unit of gain</dt>
            <dd className={`num${cheaper === 0 ? ' measured__loss' : ''}`}>
              {cheaper} of {cost.team_configurations}
            </dd>
          </div>
        )}
      </dl>
      {data.held_out_N32 && <HeldOut scores={data.held_out_N32} />}
      <Origin data={data as unknown as JsonObject} file={file} />
    </>
  );
}

function PredictionView({ data, file }: { data: JsonObject; file: MeasuredFile }) {
  const text = (key: string) => (typeof data[key] === 'string' ? data[key] : null);
  const assumptions = Array.isArray(data['assumptions']) ? data['assumptions'].filter((item): item is string => typeof item === 'string') : [];
  return (
    <>
      <p className="measured__prediction">{text('label') ?? 'Prediction'}</p>
      {text('question') && <p className="measured__text">{text('question')}</p>}
      {text('status') && (
        <p className="measured__text">
          <b>Status:</b> {text('status')}
          {text('expected_input') && (
            <>
              {' '}
              (waits for <code>{text('expected_input')}</code>)
            </>
          )}
          .
        </p>
      )}
      {assumptions.length > 0 && (
        <details className="measured__details">
          <summary>Assumptions ({assumptions.length})</summary>
          <ul>
            {assumptions.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </details>
      )}
      <Origin data={data} file={file} />
    </>
  );
}

const ARMS: Array<[string, string]> = [
  ['none', 'Plain Git'],
  ['claims', 'Claims only'],
  ['gate', 'Gate only'],
  ['both', 'Claims and gate'],
  ['all arms', 'Every arm'],
];

/** The preregistered prediction for the team experiment: what it expects, measure by measure, before any run. */
function PreregView({ data, file }: { data: JsonObject; file: MeasuredFile }) {
  const recorded = typeof data['recorded_at'] === 'string' ? data['recorded_at'].replace('T', ' ').replace(/:\d\dZ$/, ' UTC') : null;
  const experiment = isObject(data['experiment']) ? data['experiment'] : {};
  const sizes = Array.isArray(experiment['team_sizes']) ? experiment['team_sizes'].join(' and ') : null;
  const predictions = (Array.isArray(data['predictions']) ? data['predictions'] : []).filter(isObject);
  const howToRead = typeof data['how_to_read'] === 'string' ? data['how_to_read'] : null;
  return (
    <>
      <p className="measured__prediction">Prediction, not a measurement</p>
      <p className="measured__text">
        Written down{recorded ? ` at ${recorded}` : ''}, before the team experiment ran: what the model expects from plain Git, claims alone, the
        gate alone, and both{sizes ? `, with teams of ${sizes} agents` : ''}. {howToRead}
      </p>
      {predictions.length > 0 && (
        <details className="measured__details">
          <summary>What it predicts ({predictions.length} measures)</summary>
          <div className="measured__predictions">
            {predictions.map((item) => {
              const metric = typeof item['metric'] === 'string' ? item['metric'] : '';
              const expected = isObject(item['prediction']) ? item['prediction'] : {};
              return (
                <div key={metric}>
                  <h4>{metric.charAt(0).toUpperCase() + metric.slice(1)}</h4>
                  {typeof item['definition'] === 'string' && <p className="measured__notes">{item['definition']}.</p>}
                  <dl>
                    {ARMS.filter(([key]) => typeof expected[key] === 'string').map(([key, label]) => (
                      <div key={key}>
                        <dt>{label}</dt>
                        <dd>{String(expected[key])}</dd>
                      </div>
                    ))}
                  </dl>
                </div>
              );
            })}
          </div>
        </details>
      )}
      <Origin data={data} file={file} />
    </>
  );
}

const pct = (value: unknown) => (typeof value === 'number' ? `${(value * 100).toFixed(1)}%` : '');

/** How many agents a repository holds before two likely share a file or a function, from its measured pair overlap. */
function CapacityView({ data, file }: { data: JsonObject; file: MeasuredFile }) {
  const repos = (Array.isArray(data['repositories']) ? data['repositories'] : []).filter(isObject);
  const rows = repos.flatMap((repo) => {
    const grains = isObject(repo['grains']) ? repo['grains'] : {};
    return (['file', 'function'] as const).flatMap((grain) => {
      const g = isObject(grains[grain]) ? grains[grain] : null;
      const head = g && isObject(g['headline']) ? g['headline'] : null;
      const cap = head && isObject(head['capacity']) ? head['capacity'] : null;
      const at = (key: string) => (cap && isObject(cap[key]) ? cap[key]['agents'] : null);
      if (!head) return [];
      return [{ key: `${String(repo['repo'])}-${grain}`, repo: String(repo['repo']), grain, q: head['q'], half: at('50%'), tenth: at('10%') }];
    });
  });
  return (
    <>
      <p className="measured__prediction">Derived from measured overlap, not a measured team</p>
      <p className="measured__text">
        From how often two changes next to each other in a real history touched the same file or function, the largest team whose chance that any
        two agents share one stays at or under a half, or a tenth. It counts shared units, not failed merges.
      </p>
      {rows.length > 0 && (
        <div className="measured__scroll" tabIndex={0} role="group" aria-label="Table, scrolls sideways when it is wider than the screen">
          <table className="measured__table">
            <caption>Agents a repository holds</caption>
            <thead>
              <tr>
                <th scope="col">Repository</th>
                <th scope="col">Unit</th>
                <th scope="col">Two changes share one</th>
                <th scope="col">At even odds</th>
                <th scope="col">At one in ten</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.key}>
                  <td>{row.repo}</td>
                  <td>{row.grain}</td>
                  <td className="num">{pct(row.q)}</td>
                  <td className="num">{typeof row.half === 'number' ? row.half : ''}</td>
                  <td className="num">{typeof row.tenth === 'number' ? row.tenth : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <Origin data={data} file={file} />
    </>
  );
}

function ModelFile({ data, file }: { data: Json; file: MeasuredFile }) {
  if (isSummary(data)) return <ModelSummaryView data={data} file={file} />;
  if (isFits(data)) {
    return (
      <>
        <p className="measured__text">
          {data.note} Each curve can be drawn against the law on the <a href="/model">model page</a>.
        </p>
        <Origin data={data as unknown as JsonObject} file={file} />
      </>
    );
  }
  if (isObject(data) && typeof data['label'] === 'string' && 'question' in data) return <PredictionView data={data} file={file} />;
  if (isObject(data) && data['schema'] === 'dibs-model/prereg/v1') return <PreregView data={data} file={file} />;
  if (isObject(data) && data['schema'] === 'dibs-model/capacity/v1') return <CapacityView data={data} file={file} />;
  return <FactSheet data={data} file={file} />;
}

interface TlaConfiguration {
  configuration: string;
  must_show: string;
  result: string;
  distinct_states?: number;
  depth?: number;
  wall_seconds?: number;
  trace_states?: number;
  as_expected?: boolean;
}

function isTla(data: Json): data is JsonObject & { configurations: Json[] } {
  return isObject(data) && data['schema'] === 'dibs-tla/summary/v1' && Array.isArray(data['configurations']);
}

/** "ok" reads as passing; "invariant:Exclusive" as breaking Exclusive. */
export function tlcOutcome(value: string): string {
  if (value === 'ok') return 'passes';
  const [, name] = value.split(':');
  return name ? `breaks ${name}` : value;
}

function TlaView({ data, file }: { data: JsonObject & { configurations: Json[] }; file: MeasuredFile }) {
  const rows = data.configurations.filter(isObject) as unknown as TlaConfiguration[];
  const missed = rows.filter((row) => row.as_expected !== true);
  const passing = rows.filter((row) => row.must_show === 'ok').length;
  const notes = Array.isArray(data['run_notes']) ? data['run_notes'].filter((item): item is string => typeof item === 'string') : [];
  return (
    <>
      <p className={`measured__verdict${missed.length > 0 ? ' is-loss' : ''}`}>
        {missed.length === 0
          ? `All ${rows.length} configurations did what they must: ${passing} hold every property, and ${rows.length - passing} broken variants are caught with a counterexample.`
          : `${missed.length} of ${rows.length} configurations did not do what they must: ${missed.map((row) => row.configuration).join(', ')}.`}
      </p>
      {typeof data['note'] === 'string' && (
        // The file points at its own key; the page shows that key as the notes below.
        <p className="measured__text">{data['note'].replace('(see run_notes)', '(see how it was run, below)')}</p>
      )}
      <div className="measured__scroll" tabIndex={0} role="group" aria-label="Table, scrolls sideways when it is wider than the screen">
        <table className="measured__table">
          <thead>
            <tr>
              <th scope="col">Configuration</th>
              <th scope="col">TLC found</th>
              <th scope="col">States</th>
              <th scope="col">Depth</th>
              <th scope="col">Time</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.configuration} className={row.as_expected === true ? undefined : 'measured__loss'}>
                <th scope="row">{row.configuration}</th>
                <td>
                  {tlcOutcome(row.result)}
                  {row.as_expected === true ? ', as it must' : `, but it must ${row.must_show === 'ok' ? 'pass' : `break ${row.must_show.split(':')[1] ?? row.must_show}`}`}
                </td>
                <td className="num">{row.distinct_states !== undefined ? formatCount(row.distinct_states) : ''}</td>
                <td className="num">{row.depth ?? ''}</td>
                <td className="num">{row.wall_seconds !== undefined ? `${row.wall_seconds} s` : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {notes.length > 0 && (
        <details className="measured__details">
          <summary>How it was run ({notes.length} notes)</summary>
          <ul>
            {notes.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </details>
      )}
      <Origin data={data} file={file} />
    </>
  );
}

function pct1(fraction: number): string {
  return `${(fraction * 100).toFixed(1)}%`;
}

function isReplayDigest(data: Json): boolean {
  return isObject(data) && data['schema'] === 'dibs-web/replay-digest/v1';
}

function isFleetDigest(data: Json): boolean {
  return isObject(data) && data['schema'] === 'dibs-web/fleet-digest/v1';
}

function DigestSource({ data }: { data: JsonObject }) {
  const from = isObject(data['from']) ? data['from'] : null;
  const file = typeof from?.['file'] === 'string' ? from['file'] : null;
  const sha = typeof from?.['sha256'] === 'string' ? from['sha256'] : null;
  if (!file) return null;
  return (
    <p className="measured__text">
      A small digest of <code>{file}</code>
      {sha ? <span className="measured__digest"> sha256 {sha.slice(0, 12)}</span> : null}, made when the site was built: every number below is copied
      from that file.
    </p>
  );
}

function EngineTable({ replay, fleet }: { replay: ReplayDigest | null; fleet: FleetDigest | null }) {
  const rows = engineRows(replay, fleet);
  if (rows.length === 0) return null;
  const names = rows[0]?.engines.map((engine) => engine.engine) ?? [];
  return (
    <div className="measured__scroll" tabIndex={0} role="group" aria-label="Table, scrolls sideways when it is wider than the screen">
      <table className="measured__table">
        <caption>Files merged cleanly, of the files Git could not merge</caption>
        <thead>
          <tr>
            <th scope="col">History</th>
            <th scope="col">Git could not merge</th>
            {names.map((name) => (
              <th key={name} scope="col">
                {name === 'mergiraf' ? 'Mergiraf' : name}
              </th>
            ))}
            <th scope="col">Same function, both sides</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const best = Math.max(...row.engines.map((engine) => engine.share));
            return (
              <tr key={row.repo}>
                <th scope="row">{row.repo}</th>
                <td className="num">{formatCount(row.files)}</td>
                {names.map((name) => {
                  const engine = row.engines.find((item) => item.engine === name);
                  return (
                    <td key={name} className={`num${name === 'dibs' && engine && engine.share < best ? ' measured__loss' : ''}`}>
                      {engine ? `${pct1(engine.share)} (${formatCount(engine.clean)})` : ''}
                    </td>
                  );
                })}
                <td className="num">{row.sameFunction ? `${pct1(row.sameFunction.share)} of ${formatCount(row.sameFunction.files)}` : ''}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function at(curve: Point[], n: number): string {
  const point = curve.find((item) => item.n === n);
  return point ? pct1(point.p) : '';
}

function ReplayView({ data, file }: { data: Json; file: MeasuredFile }) {
  if (!isObject(data)) return <FactSheet data={data} file={file} />;
  const digest = data as unknown as ReplayDigest;
  return (
    <>
      <DigestSource data={data} />
      <EngineTable replay={digest} fleet={null} />
      <div className="measured__scroll" tabIndex={0} role="group" aria-label="Table, scrolls sideways when it is wider than the screen">
        <table className="measured__table">
          <caption>Windows of N merges in a row in which two touched the same function (file in brackets)</caption>
          <thead>
            <tr>
              <th scope="col">History</th>
              <th scope="col">Changes</th>
              <th scope="col">Merges replayed</th>
              {[2, 4, 8, 16].map((n) => (
                <th key={n} scope="col">
                  N = {n}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {digest.repositories.map((repo) => (
              <tr key={repo.repo}>
                <th scope="row">{repo.repo}</th>
                <td className="num">{repo.changes === null ? '' : formatCount(repo.changes)}</td>
                <td className="num">{repo.merges_replayed === null ? '' : formatCount(repo.merges_replayed)}</td>
                {[2, 4, 8, 16].map((n) => (
                  <td key={n} className="num">
                    {at(repo.curves.function, n)} ({at(repo.curves.file, n)})
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="measured__text">
        dibs merges fewer of these files cleanly than Mergiraf or weave. It is not built to repair a conflict after the fact; it is built so two agents
        do not hold the same function at the same time, the case counted in the last column of the first table.
      </p>
      <Origin data={data} file={file} />
    </>
  );
}

function FleetView({ data, file }: { data: Json; file: MeasuredFile }) {
  if (!isObject(data)) return <FactSheet data={data} file={file} />;
  const digest = data as unknown as FleetDigest;
  const t = digest.totals;
  const rows: Array<[string, number | null]> = [
    ['Repositories listed', t.listed],
    ['Replayed', t.replayed],
    ['Counted, not yet replayed', t.counted_only],
    ['Dropped', t.dropped],
    ['Failed', t.failed],
    ['Merges extracted', t.merges],
  ];
  return (
    <>
      <DigestSource data={data} />
      <dl className="measured__facts">
        {rows
          .filter((row): row is [string, number] => row[1] !== null)
          .map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd className="num">{formatExact(value)}</dd>
            </div>
          ))}
      </dl>
      <EngineTable replay={null} fleet={digest} />
      {digest.runs.length > 0 && (
        <p className="measured__text">
          From {digest.runs.length} workflow {digest.runs.length === 1 ? 'run' : 'runs'}:{' '}
          {digest.runs.map((url, i) => (
            <span key={url}>
              {i > 0 ? ', ' : ''}
              <a href={url}>{url.split('/').at(-1)}</a>
            </span>
          ))}
          .
        </p>
      )}
      <Origin data={data} file={file} />
    </>
  );
}

function isConflictsDigest(data: Json): boolean {
  return isObject(data) && data['schema'] === 'dibs-web/conflicts-digest/v1';
}

function ConflictsView({ data, file }: { data: Json; file: MeasuredFile }) {
  const facts = isObject(data) ? conflictFacts(data as unknown as ConflictsDigest) : null;
  if (!isObject(data) || !facts) return <FactSheet data={data} file={file} />;
  const rows: Array<[string, string]> = [
    ['Real conflicts in parsed languages', formatExact(facts.parsed)],
    ['Inside one function or other named entity', `${formatExact(facts.same)} (${percentOne(facts.share)})`],
    ['Codebases', facts.everyMerge ? `${facts.repos}, every merge replayed` : `${facts.repos}, some sampled (preliminary)`],
  ];
  if (facts.interval) rows.push(['95% interval, resampling codebases', `${percentOne(facts.interval[0])} to ${percentOne(facts.interval[1])}`]);
  if (facts.everyMerge && facts.pending > 0) rows.push(['Large codebases still on samples, left out', String(facts.pending)]);
  if (facts.gitClean)
    rows.push(['Same-entity overlaps Git merged cleanly anyway', `${formatExact(facts.gitClean.clean)} of ${formatExact(facts.gitClean.overlaps)} (${percentOne(facts.gitClean.share)})`]);
  return (
    <>
      <DigestSource data={data} />
      <dl className="measured__facts">
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd className="num">{value}</dd>
          </div>
        ))}
      </dl>
      <Origin data={data} file={file} />
    </>
  );
}

interface Family {
  id: string;
  kicker: string;
  title: string;
  what: string;
  match: (path: string) => boolean;
  command: string;
  render: (data: Json, file: MeasuredFile) => ReactNode;
  /** What one file is, for the count in the corner. */
  unit: [string, string];
  /** Files in this order first, by path; the rest newest first after them. */
  order?: string[];
}

const FAMILIES: Family[] = [
  {
    id: 'replay',
    kicker: 'History replay',
    title: 'Real merges, replayed',
    what: 'Merges from real project histories, merged again by Git, Mergiraf, weave and dibs, with the outcomes counted, and how often changes in flight share a file or a function.',
    match: (path) => path === 'replay/digest.json' || path === 'replay/fleet/digest.json' || path === 'replay/fleet/conflicts-digest.json',
    command: 'results/replay/summary.json',
    render: (data, file) =>
      isReplayDigest(data) ? (
        <ReplayView data={data} file={file} />
      ) : isFleetDigest(data) ? (
        <FleetView data={data} file={file} />
      ) : isConflictsDigest(data) ? (
        <ConflictsView data={data} file={file} />
      ) : (
        <FactSheet data={data} file={file} />
      ),
    unit: ['file', 'files'],
    order: ['replay/digest.json', 'replay/fleet/digest.json', 'replay/fleet/conflicts-digest.json'],
  },
  {
    id: 'tla',
    kicker: 'Model check',
    title: 'The protocol, checked by TLC',
    what: 'The TLA+ specification of claims, the gate and leases, checked for every state a small team can reach, plus broken variants that must fail.',
    match: (path) => path === 'tla/summary.json',
    command: 'results/tla/summary.json',
    render: (data, file) => (isTla(data) ? <TlaView data={data} file={file} /> : <FactSheet data={data} file={file} />),
    unit: ['run', 'runs'],
  },
  {
    id: 'model',
    kicker: 'Scaling model',
    title: 'Fits of the scaling law',
    what: 'Three scaling laws fitted to published multi-agent speedup curves, then asked to predict a point they were not shown.',
    match: (path) => path.startsWith('model/'),
    command: 'results/model/*.json',
    render: (data, file) => <ModelFile data={data} file={file} />,
    unit: ['file', 'files'],
    order: ['model/summary.json', 'model/prediction.json', 'model/fits.json'],
  },
  {
    id: 'bench',
    kicker: 'Benchmark',
    title: 'OptimizationBench runs',
    what: "Runs of Replit's OptimizationBench task images on hosted runners. Each run says in its own words what it is and is not.",
    match: (path) => path.startsWith('bench/'),
    command: 'results/bench/*.json',
    render: (data, file) => <BenchRun data={data} file={file} />,
    unit: ['run', 'runs'],
  },
];

function ordered(files: MeasuredFile[], order: string[] = []): MeasuredFile[] {
  const rank = (file: MeasuredFile) => (order.includes(file.path) ? order.indexOf(file.path) : order.length);
  return [...files].reverse().sort((a, b) => rank(a) - rank(b));
}

function FamilyCard({ family, files }: { family: Family; files: MeasuredFile[] }) {
  const newest = files.map((file) => file.modified).sort().at(-1);
  return (
    <section className={`measured__card${files.length === 0 ? ' is-empty' : ''}`} aria-labelledby={`measured-${family.id}`}>
      <header className="measured__head">
        <p className="kicker">{family.kicker}</p>
        <p className={`measured__status${files.length === 0 ? '' : ' is-on'}`}>
          {files.length === 0 ? 'Not run yet' : `${files.length} ${files.length === 1 ? family.unit[0] : family.unit[1]}${newest ? `, ${newest.slice(0, 10)}` : ''}`}
        </p>
      </header>
      <h3 className="measured__title" id={`measured-${family.id}`}>
        {family.title}
      </h3>
      <p className="measured__what">{family.what}</p>
      {files.length === 0 ? (
        <p className="measured__none">
          No result file yet. This card fills in when <code>{family.command}</code> exists and the site is rebuilt. No number is shown until then.
        </p>
      ) : (
        <div className="measured__files">
          {ordered(files, family.order).map((file) => (
            <LoadedFile key={file.path} file={file} render={(data) => family.render(data, file)} />
          ))}
        </div>
      )}
    </section>
  );
}

export function Measured() {
  const index = useMeasuredIndex();
  if (index.status !== 'ok') return <div aria-busy="true" className="measured__busy" />;
  const files = index.data.files.filter((file) => !file.path.startsWith('runs/'));
  const cards = FAMILIES.map((family) => ({ family, files: files.filter((file) => family.match(file.path)) }));
  // Results that exist come first; the empty slots wait at the end.
  const ordered = [...cards.filter((card) => card.files.length > 0), ...cards.filter((card) => card.files.length === 0)];
  return (
    <div className="measured">
      {ordered.map(({ family, files: own }) => (
        <FamilyCard key={family.id} family={family} files={own} />
      ))}
    </div>
  );
}

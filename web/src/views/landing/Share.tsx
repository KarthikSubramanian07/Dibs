/**
 * How often changes in flight share a file or a function, by repository.
 *
 * The table is results/replay/fleet/headcount.json (the Git entry of
 * results/model/capacity.json until the fleet reports). The chart is the
 * measured curves from the fleet digest: for N changes merged one after
 * another in the real history, the share of windows in which two of them
 * touched the same unit.
 */

import { useId, useState } from 'react';

import type { FleetDigest, Point } from '../../data/replay';
import { formatCount } from '../../format';
import { MODEL_DOC_URL } from '../../site';
import { type GrainHeadcount, type ShareRow, type ShareSort, rankRows, shortName } from './data';

const X_TICKS = [2, 4, 8, 16, 32, 64];

function pct(fraction: number): string {
  return `${Math.round(fraction * 100)}%`;
}

function at(curve: Point[], n: number): Point | undefined {
  return curve.find((point) => point.n === n);
}

/** All measured curves in grey, the chosen repository's file and function curves on top. */
export function CurveChart({ fleet, repo }: { fleet: FleetDigest; repo: string | null }) {
  const w = 480;
  const h = 280;
  const pad = { l: 38, r: 10, t: 12, b: 36 };
  const x = (n: number) => pad.l + ((Math.log2(n) - 1) / (Math.log2(64) - 1)) * (w - pad.l - pad.r);
  const y = (p: number) => pad.t + (1 - p) * (h - pad.t - pad.b);
  const line = (curve: Point[]) => curve.map((point, i) => `${i === 0 ? 'M' : 'L'}${x(point.n).toFixed(1)} ${y(point.p).toFixed(1)}`).join(' ');
  const band = (curve: Point[]) =>
    curve.length === 0
      ? ''
      : `${curve.map((point, i) => `${i === 0 ? 'M' : 'L'}${x(point.n).toFixed(1)} ${y(point.hi).toFixed(1)}`).join(' ')} ${[...curve]
          .reverse()
          .map((point) => `L${x(point.n).toFixed(1)} ${y(point.lo).toFixed(1)}`)
          .join(' ')} Z`;
  const chosen = fleet.repositories.find((item) => item.repo === repo) ?? null;
  const fn = chosen?.curves.function ?? [];
  const file = chosen?.curves.file ?? [];
  const eight = { fn: at(fn, 8), file: at(file, 8) };
  const label = chosen
    ? `Measured share of windows in which two changes touch the same unit, for ${chosen.repo}. ${[2, 4, 8, 16, 32]
        .map((n) => {
          const a = at(fn, n);
          const b = at(file, n);
          return `${n} in flight: ${a ? pct(a.p) : 'not measured'} by function, ${b ? pct(b.p) : 'not measured'} by file`;
        })
        .join('; ')}.`
    : 'Measured curves of every replayed repository.';
  return (
    <figure className="curves">
      <svg viewBox={`0 0 ${w} ${h}`} role="img" aria-label={label}>
        {[0, 0.25, 0.5, 0.75, 1].map((p) => (
          <g key={p}>
            <line className={p === 0.5 ? 'curves__half' : 'curves__grid'} x1={pad.l} x2={w - pad.r} y1={y(p)} y2={y(p)} />
            <text className="curves__tick" x={pad.l - 8} y={y(p) + 3.5} textAnchor="end">
              {pct(p)}
            </text>
          </g>
        ))}
        <line className="curves__grid" x1={pad.l} x2={w - pad.r} y1={y(0.1)} y2={y(0.1)} strokeDasharray="2 4" />
        {X_TICKS.map((n) => (
          <text key={n} className="curves__tick" x={x(n)} y={h - pad.b + 17} textAnchor="middle">
            {n}
          </text>
        ))}
        <text className="curves__axis" x={w - pad.r} y={h - 2} textAnchor="end">
          changes in flight at once
        </text>
        {fleet.repositories
          .filter((item) => item.repo !== repo)
          .map((item) => (
            <path key={item.repo} className="curves__other" d={line(item.curves.function)} />
          ))}
        {chosen && (
          <>
            <path className="curves__band" d={band(fn)} />
            <path className="curves__file" d={line(file)} />
            <path className="curves__fn" d={line(fn)} />
            {eight.fn && <circle className="curves__mark" cx={x(8)} cy={y(eight.fn.p)} r="4" />}
            {eight.file && <circle className="curves__mark curves__mark--file" cx={x(8)} cy={y(eight.file.p)} r="3.5" />}
          </>
        )}
      </svg>
      <figcaption className="curves__key">
        <span>
          <i className="curves__swatch curves__swatch--fn" aria-hidden="true" />
          {chosen ? shortName(chosen.repo) : ''} by function
          {eight.fn ? `, ${pct(eight.fn.p)} at 8` : ''}
        </span>
        <span>
          <i className="curves__swatch curves__swatch--file" aria-hidden="true" />
          by file{eight.file ? `, ${pct(eight.file.p)} at 8` : ''}
        </span>
        <span>
          <i className="curves__swatch curves__swatch--other" aria-hidden="true" />
          the other {fleet.repositories.length - (chosen ? 1 : 0)} repositories, by function
        </span>
      </figcaption>
    </figure>
  );
}

function cell(grain: GrainHeadcount | null, key: 'at50' | 'at10') {
  if (!grain) return '';
  const range = key === 'at50' ? grain.range50 : grain.range10;
  const value = grain[key];
  return range && (range[0] !== value || range[1] !== value) ? (
    <>
      {value}
      <span className="share__range">
        {range[0]} to {range[1]}
      </span>
    </>
  ) : (
    value
  );
}

const SORTS: { key: ShareSort; label: string }[] = [
  { key: 'function', label: 'By function' },
  { key: 'file', label: 'By file' },
  { key: 'merges', label: 'Most merges' },
  { key: 'repo', label: 'Name' },
];

export function ShareTable({ rows, selected, onSelect }: { rows: ShareRow[]; selected: string | null; onSelect: (repo: string) => void }) {
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<ShareSort>('function');
  const id = useId();
  const shown = rankRows(rows, query, sort);
  return (
    <div className="share__tablewrap">
      <div className="share__tools">
        <label className="share__search" htmlFor={`${id}-q`}>
          <span className="sr-only">Find a repository</span>
          <input
            id={`${id}-q`}
            type="search"
            placeholder="Find a repository"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <div className="share__sorts" role="group" aria-label="Rank by">
          {SORTS.map((item) => (
            <button key={item.key} type="button" aria-pressed={sort === item.key} onClick={() => setSort(item.key)}>
              {item.label}
            </button>
          ))}
        </div>
      </div>
      <div className="share__scroll">
        <table className="share__table">
          <caption className="sr-only">
            Agents that fit before two are more likely than not, or one in ten, to share a function or a file, by repository
          </caption>
          <thead>
            <tr>
              <th scope="col" className="is-num share__rank">
                <span className="sr-only">Rank</span>
              </th>
              <th scope="col">Repository</th>
              <th scope="col" className="is-num is-wide">
                Merges replayed
              </th>
              <th scope="col" className="is-num">
                <span className="share__head">Function</span>1 in 2
              </th>
              <th scope="col" className="is-num is-wide">
                <span className="share__head">Function</span>1 in 10
              </th>
              <th scope="col" className="is-num">
                <span className="share__head">File</span>1 in 2
              </th>
              <th scope="col" className="is-num is-wide">
                <span className="share__head">File</span>1 in 10
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((row, i) => (
              <tr key={row.repo} className={row.repo === selected ? 'is-selected' : undefined}>
                <td className="is-num num share__rank">{i + 1}</td>
                <th scope="row">
                  <button type="button" className="share__repo" aria-pressed={row.repo === selected} onClick={() => onSelect(row.repo)}>
                    {row.repo}
                  </button>
                  {row.wholeHistory === false && (
                    <span className="share__note" title={row.sampleNote ?? undefined}>
                      The oldest merges only, not the whole history
                    </span>
                  )}
                </th>
                <td className="is-num num is-wide">
                  {row.merges === null ? '' : formatCount(row.merges)}
                  {row.mergesInHistory !== null && row.mergesInHistory !== row.merges && (
                    <span className="share__of">of {formatCount(row.mergesInHistory)}</span>
                  )}
                </td>
                <td className="is-num num is-key">{cell(row.function, 'at50')}</td>
                <td className="is-num num is-wide">{cell(row.function, 'at10')}</td>
                <td className="is-num num">{cell(row.file, 'at50')}</td>
                <td className="is-num num is-wide">{cell(row.file, 'at10')}</td>
              </tr>
            ))}
            {shown.length === 0 && (
              <tr>
                <td colSpan={7} className="share__empty">
                  No replayed repository matches “{query.trim()}”.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <p className="share__method">
        Each number is the most agents that fit before the chance that some two of them touch the same function (or file) passes one in two, or one in
        ten, if agents change code the way the history did. Derived from the measured overlap of two merges made next to each other, by assuming each pair
        shares a unit independently of the others, which makes each one a lower bound. A shared function is contention, not a failed merge.{' '}
        <a href={MODEL_DOC_URL}>How it is derived, in docs/MODEL.md</a>.
      </p>
    </div>
  );
}

/**
 * A line chart drawn by hand: SVG for the marks, d3 for the scales and the
 * line shape, HTML for the legend, the tooltip and the table.
 *
 * Rules it keeps:
 * - one y axis
 * - every series has a name in the legend and, when there are four or fewer,
 *   at the end of its line, so color is never the only way to tell them apart
 * - the same numbers are available as a table
 * - hovering or moving with the arrow keys reads out every series at one x
 */

import { scaleLinear } from 'd3-scale';
import { area, line } from 'd3-shape';
import { type KeyboardEvent, type PointerEvent, type ReactNode, useMemo, useState } from 'react';

import { useSize } from '../components/useSize';
import './viz.css';

export interface ChartPoint {
  x: number;
  y: number;
  /** Bounds of an interval around y, drawn as a band. */
  lo?: number;
  hi?: number;
}

export interface ChartSeries {
  id: string;
  label: string;
  /** A CSS color. */
  color: string;
  /** SVG dash pattern, so lines differ by more than color. */
  dash?: string;
  /** A thin reference line: no markers, no end label, left out of the tooltip. */
  reference?: boolean;
  points: ChartPoint[];
}

/** A single measured point drawn on top of the lines. */
export interface ChartDot {
  x: number;
  y: number;
  label: string;
  color: string;
}

interface LineChartProps {
  series: ChartSeries[];
  dots?: ChartDot[];
  /** What the chart shows, for screen readers. */
  label: string;
  xLabel: string;
  yLabel: string;
  formatX?: (value: number) => string;
  formatY?: (value: number) => string;
  /** Fixed y range. Without it the range runs from zero to the largest value. */
  yDomain?: [number, number];
  /** Fixed x range. Without it the range covers the data. */
  xDomain?: [number, number];
  xTicks?: number[];
  height?: number;
  /** Heading of the x column in the table. */
  tableX?: string;
  /** Draws a vertical rule at this x, with a label. */
  marker?: { x: number; label: string };
  children?: ReactNode;
}

const MARGIN = { top: 14, right: 16, bottom: 40, left: 52 };

export function LineChart({
  series,
  dots = [],
  label,
  xLabel,
  yLabel,
  formatX = String,
  formatY = String,
  yDomain,
  xDomain,
  xTicks,
  height = 340,
  tableX = xLabel,
  marker,
}: LineChartProps) {
  const [ref, size] = useSize<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);

  const xs = useMemo(() => {
    const set = new Set<number>();
    for (const item of series) if (!item.reference) for (const point of item.points) set.add(point.x);
    return [...set].sort((a, b) => a - b);
  }, [series]);

  const named = series.filter((item) => !item.reference);
  const endLabels = named.length <= 4;
  const width = Math.max(size.width, 240);
  const narrow = width < 520;
  const right = endLabels && !narrow ? Math.max(MARGIN.right, 12 + Math.max(...named.map((item) => item.label.length), 0) * 7) : MARGIN.right;
  const inner = { left: MARGIN.left, right: width - right, top: MARGIN.top, bottom: height - MARGIN.bottom };

  const allX = series.flatMap((item) => item.points.map((point) => point.x)).concat(dots.map((dot) => dot.x));
  const allY = series.flatMap((item) => item.points.flatMap((point) => [point.y, point.hi ?? point.y])).concat(dots.map((dot) => dot.y));
  const x = scaleLinear()
    .domain(xDomain ?? [Math.min(...allX, 0), Math.max(...allX, 1)])
    .range([inner.left, inner.right]);
  const y = scaleLinear()
    .domain(yDomain ?? [0, Math.max(...allY, 1)])
    .range([inner.bottom, inner.top]);
  if (!yDomain) y.nice(5);

  const path = line<ChartPoint>()
    .x((point) => x(point.x))
    .y((point) => y(point.y));
  const band = area<ChartPoint>()
    .x((point) => x(point.x))
    .y0((point) => y(point.lo ?? point.y))
    .y1((point) => y(point.hi ?? point.y));

  const ticksY = y.ticks(5);
  const ticksX = xTicks ?? x.ticks(narrow ? 5 : 8);

  const nearest = (clientX: number, left: number): number | null => {
    if (xs.length === 0) return null;
    const value = x.invert(clientX - left);
    let best = xs[0] as number;
    for (const candidate of xs) if (Math.abs(candidate - value) < Math.abs(best - value)) best = candidate;
    return best;
  };
  const onMove = (event: PointerEvent<SVGSVGElement>) => setHover(nearest(event.clientX, event.currentTarget.getBoundingClientRect().left));
  const onKey = (event: KeyboardEvent<SVGSVGElement>) => {
    if (event.key === 'Escape') return setHover(null);
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const at = hover === null ? -1 : xs.indexOf(hover);
    const next = event.key === 'ArrowRight' ? Math.min(xs.length - 1, at + 1) : Math.max(0, at <= 0 ? 0 : at - 1);
    setHover(xs[next] ?? null);
  };

  const readout =
    hover === null
      ? []
      : named.flatMap((item) => {
          const point = item.points.find((candidate) => candidate.x === hover);
          return point ? [{ item, point }] : [];
        });
  const tipLeft = hover === null ? 0 : x(hover);
  const tipOnLeft = tipLeft > width * 0.6;

  // End labels, nudged apart so two lines that finish close together stay readable.
  const ends = named
    .flatMap((item) => {
      const last = item.points[item.points.length - 1];
      return last ? [{ item, at: y(last.y), x: x(last.x) }] : [];
    })
    .sort((a, b) => a.at - b.at);
  for (let i = 1; i < ends.length; i += 1) {
    const previous = ends[i - 1];
    const current = ends[i];
    if (previous && current && current.at - previous.at < 15) current.at = previous.at + 15;
  }

  return (
    <figure className="viz">
      <ul className="viz__legend" aria-label="Series">
        {series.map((item) => (
          <li key={item.id}>
            <svg width="26" height="10" aria-hidden="true">
              <line x1="1" x2="25" y1="5" y2="5" stroke={item.color} strokeWidth={item.reference ? 1.5 : 2.5} strokeDasharray={item.dash} />
            </svg>
            {item.label}
          </li>
        ))}
        {[...new Map(dots.map((dot) => [dot.label, dot])).values()].map((dot) => (
          <li key={`dot-${dot.label}`}>
            <svg width="12" height="12" aria-hidden="true">
              <circle cx="6" cy="6" r="4.5" fill={dot.color} />
            </svg>
            {dot.label}
          </li>
        ))}
      </ul>
      <div className="viz__plot" ref={ref} style={{ height }}>
        {size.width > 0 && (
          <svg
            width={width}
            height={height}
            role="img"
            aria-label={`${label} Use the left and right arrow keys to read values.`}
            tabIndex={0}
            onPointerMove={onMove}
            onPointerLeave={() => setHover(null)}
            onKeyDown={onKey}
            onBlur={() => setHover(null)}
          >
            {ticksY.map((tick) => (
              <g key={tick}>
                <line className="viz__grid" x1={inner.left} x2={inner.right} y1={y(tick)} y2={y(tick)} />
                <text className="viz__tick" x={inner.left - 8} y={y(tick)} textAnchor="end" dominantBaseline="central">
                  {formatY(tick)}
                </text>
              </g>
            ))}
            {ticksX.map((tick) => (
              <text key={tick} className="viz__tick" x={x(tick)} y={inner.bottom + 16} textAnchor="middle">
                {formatX(tick)}
              </text>
            ))}
            <line className="viz__axis" x1={inner.left} x2={inner.right} y1={inner.bottom} y2={inner.bottom} />
            <text className="viz__axis-label" x={(inner.left + inner.right) / 2} y={height - 4} textAnchor="middle">
              {xLabel}
            </text>
            <text className="viz__axis-label" x={inner.left - 40} y={inner.top - 2} textAnchor="start">
              {yLabel}
            </text>

            {marker && x(marker.x) >= inner.left && x(marker.x) <= inner.right && (
              <g>
                <line className="viz__marker" x1={x(marker.x)} x2={x(marker.x)} y1={inner.top} y2={inner.bottom} />
                <text className="viz__marker-label" x={x(marker.x) + (x(marker.x) > inner.right - 90 ? -6 : 6)} y={inner.top + 10} textAnchor={x(marker.x) > inner.right - 90 ? 'end' : 'start'}>
                  {marker.label}
                </text>
              </g>
            )}

            {series.map((item) =>
              item.points.some((point) => point.lo !== undefined && point.hi !== undefined) ? (
                <path key={`band-${item.id}`} d={band(item.points) ?? undefined} fill={item.color} opacity={0.14} />
              ) : null,
            )}
            {series.map((item) => (
              <path
                key={item.id}
                className="viz__line"
                d={path(item.points) ?? undefined}
                stroke={item.color}
                strokeWidth={item.reference ? 1.25 : 2}
                strokeDasharray={item.dash}
              />
            ))}
            {named.map((item) =>
              item.points.length <= 24
                ? item.points.map((point) => <circle key={`${item.id}-${point.x}`} className="viz__point" cx={x(point.x)} cy={y(point.y)} r={3} fill={item.color} />)
                : null,
            )}
            {dots.map((dot, index) => (
              <circle key={index} className="viz__dot" cx={x(dot.x)} cy={y(dot.y)} r={5} fill={dot.color}>
                <title>{`${dot.label}: ${formatY(dot.y)} at ${formatX(dot.x)}`}</title>
              </circle>
            ))}
            {endLabels &&
              !narrow &&
              ends.map(({ item, at, x: endX }) => (
                <text key={`end-${item.id}`} className="viz__end" x={endX + 8} y={at} dominantBaseline="central">
                  {item.label}
                </text>
              ))}

            {hover !== null && (
              <g pointerEvents="none">
                <line className="viz__cross" x1={tipLeft} x2={tipLeft} y1={inner.top} y2={inner.bottom} />
                {readout.map(({ item, point }) => (
                  <circle key={item.id} className="viz__hover" cx={x(point.x)} cy={y(point.y)} r={5} fill={item.color} />
                ))}
              </g>
            )}
          </svg>
        )}
        {hover !== null && readout.length > 0 && (
          <div className="viz__tip" style={tipOnLeft ? { right: width - tipLeft + 12 } : { left: tipLeft + 12 }} role="status">
            <p className="viz__tip-x">
              {xLabel}: <b>{formatX(hover)}</b>
            </p>
            {readout.map(({ item, point }) => (
              <p key={item.id}>
                <i style={{ background: item.color }} />
                {item.label} <b>{formatY(point.y)}</b>
              </p>
            ))}
          </div>
        )}
      </div>
      <details className="viz__table">
        <summary>Show the numbers</summary>
        <div className="viz__scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">{tableX}</th>
                {named.map((item) => (
                  <th scope="col" key={item.id}>
                    {item.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {xs.map((value) => (
                <tr key={value}>
                  <th scope="row">{formatX(value)}</th>
                  {named.map((item) => {
                    const point = item.points.find((candidate) => candidate.x === value);
                    return <td key={item.id}>{point ? formatY(point.y) : ''}</td>;
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}

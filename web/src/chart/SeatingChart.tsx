/**
 * The map: files as lanes, functions as blocks, colored by whoever
 * holds dibs on them.
 *
 * Drawn as one SVG at one pixel per unit, from the pure layout in layout.ts.
 * Because block positions are computed, not measured, the chart can draw
 * heads-up links between coupled blocks and anchor the denial callout
 * without reading the DOM back.
 *
 * What each mark means:
 * - gray block: nobody holds it
 * - colored block with a yellow tab: held, by the agent of that color and number
 * - ink outline: on its way through the gate
 * - dots under a block: agents waiting in line for it
 * - dashed link: a heads-up between two coupled functions held by different agents
 * - dashed outline: suggested instead of a function that was already called
 *
 * A plain Git run has no claims to draw. For those the chart paints by
 * editor instead: a block takes the color of the last agent that edited it,
 * with no yellow tab because nobody called dibs, and a block that two or
 * more agents have edited is hatched in red.
 */

import { type CSSProperties, type KeyboardEvent, memo, useId, useMemo, useState } from 'react';

import { AgentTag, agentColor, agentGlyph, onAgentColor } from '../components/AgentTag';
import { useSize } from '../components/useSize';
import { shortName } from '../state/describe';
import type { Denial, ViewState } from '../state/reducer';
import { fileLanes, holderOf } from '../state/selectors';
import { type BlockRect, type ChartLayout, layoutChart, neighborBlock } from './layout';
import './chart.css';

interface SeatingChartProps {
  state: ViewState;
  /** The current moment in run time, ms since the epoch. Effects fade relative to it. */
  now: number;
  /** How long a denial, a heads-up or an edit flash stays visible, in ms of run time. */
  effectMs: number;
  /** Small, non-interactive variant for the home page. */
  compact?: boolean;
  /** Size the lanes to fill the height of the container. Without it the chart is as tall as its lanes need. */
  fill?: boolean;
  /** What a block's color means: who holds dibs on it, or who edited it last. */
  paint?: 'holders' | 'editors';
}

const LANE_GAP = 9;
const TAB_HEIGHT = 4;

function colorOf(state: ViewState, agent: string): number {
  return state.agents[agent]?.color ?? 0;
}

function center(rect: BlockRect): { x: number; y: number } {
  return { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
}

/** A gentle arc between two blocks. It bows sideways for blocks in the same lane so it does not hide behind them. */
function linkPath(a: BlockRect, b: BlockRect): string {
  const from = center(a);
  const to = center(b);
  if (a.lane === b.lane) {
    const lift = Math.min(26, 10 + Math.abs(to.x - from.x) * 0.12);
    return `M${from.x} ${a.y} Q${(from.x + to.x) / 2} ${a.y - lift} ${to.x} ${b.y}`;
  }
  const bend = (to.y - from.y) * 0.5;
  return `M${from.x} ${from.y} C${from.x} ${from.y + bend} ${to.x} ${to.y - bend} ${to.x} ${to.y}`;
}

function describeBlock(state: ViewState, id: string): string {
  const entity = state.entities[id];
  const claim = holderOf(state, id);
  const size = entity && entity.lines > 0 ? `${entity.lines} lines` : 'size unknown';
  const held = claim ? `held by ${claim.agent}` : 'free';
  return `${shortName(id)}, ${size}, ${held}`;
}

export const SeatingChart = memo(function SeatingChart({ state, now, effectMs, compact = false, fill = false, paint = 'holders' }: SeatingChartProps) {
  const [ref, size] = useSize<HTMLDivElement>();
  const hatchId = useId();
  const [active, setActive] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);

  const { files, entities } = state;
  const lanes = useMemo(() => fileLanes({ files, entities }), [files, entities]);

  const sideLabels = size.width >= 620;
  const labelWidth = sideLabels ? (compact ? 112 : 148) : 0;
  // On a narrow screen file names sit above their lanes. The small chart on the home page leaves them out to stay small.
  const namesAbove = !sideLabels && !compact;
  const labelRow = namesAbove ? 17 : 0;
  const layout: ChartLayout = useMemo(() => {
    const rows = Math.max(1, lanes.length);
    const perLane = fill && size.height > 0 ? Math.floor((size.height - TAB_HEIGHT + LANE_GAP) / rows) : compact ? 21 : 30;
    // A small repository gets taller lanes, up to a limit, so the map never sits in an empty box.
    const pitch = Math.max(compact ? 16 : 22, Math.min(perLane, compact ? 44 : 88));
    const blockHeight = Math.max(10, pitch - LANE_GAP);
    return layoutChart(lanes, {
      width: Math.max(0, size.width),
      labelWidth,
      blockHeight: namesAbove ? 18 : blockHeight,
      laneGap: LANE_GAP,
      blockGap: 2,
      minBlock: 5,
      labelRow,
    });
  }, [lanes, size.width, size.height, labelWidth, labelRow, namesAbove, compact, fill]);

  const fresh = (at: number): boolean => now - at >= 0 && now - at < effectMs;
  const denial: Denial | undefined = state.denials.findLast((item) => fresh(item.at));
  const contested = new Set(denial ? (denial.holders.length > 0 ? denial.holders.map((holder) => holder.entity) : denial.entities) : []);
  const suggested = new Set(denial?.suggestions ?? []);
  const inPass = new Set(state.passQueue[0]?.footprint.map((entry) => entry.id) ?? []);
  // Each side of a coupled pair is told separately, so a pair arrives as two notes. Draw it once.
  const linked = new Set<string>();
  const links = state.headsups.filter((item) => {
    if (!fresh(item.at)) return false;
    const pair = item.entity < item.coupled ? `${item.entity}|${item.coupled}` : `${item.coupled}|${item.entity}`;
    if (linked.has(pair)) return false;
    linked.add(pair);
    return true;
  });

  const byEditor = paint === 'editors';
  const heldTotal = Object.keys(state.holders).length;
  const overlapTotal = byEditor ? Object.values(state.activity).filter((item) => item.editors.length > 1).length : 0;
  const label = byEditor
    ? `Files and functions: ${lanes.length} files, ${layout.blocks.length} functions, ${overlapTotal} edited by two or more agents.`
    : `The map: ${lanes.length} files, ${layout.blocks.length} functions, ${heldTotal} held.`;

  const onKeyDown = (event: KeyboardEvent<SVGSVGElement>) => {
    if (event.key === 'Escape') {
      setActive(null);
      return;
    }
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    setActive(neighborBlock(layout, active, event.key));
  };

  const activeRect = active ? layout.byId.get(active) : undefined;
  const denialRect = denial ? layout.byId.get([...contested][0] ?? '') : undefined;
  const svgHeight = layout.height + TAB_HEIGHT;

  return (
    <div className={`chart${compact ? ' chart--compact' : ''}`} ref={ref}>
      {size.width > 0 && (
        <svg
          className="chart__svg"
          width={layout.width}
          height={svgHeight}
          viewBox={`0 ${-TAB_HEIGHT} ${layout.width} ${svgHeight}`}
          role={compact ? 'img' : 'group'}
          aria-label={label}
          tabIndex={compact ? undefined : 0}
          aria-activedescendant={active && focused ? `seat-${active}` : undefined}
          onKeyDown={compact ? undefined : onKeyDown}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onMouseLeave={() => !focused && setActive(null)}
        >
          <defs>
            <pattern id={hatchId} width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <rect width="2.2" height="5" className="chart__hatch" />
            </pattern>
          </defs>
          {layout.lanes.map((lane) => {
            const slash = lane.path.lastIndexOf('/');
            const fileHolder = state.holders[`${lane.path}#file:*`];
            const blockHeight = layout.blocks.find((block) => block.y === lane.blockY)?.h ?? 16;
            const mid = lane.blockY + blockHeight / 2;
            return (
              <g key={lane.path}>
                <line className="chart__rail" x1={lane.trackX} x2={layout.width} y1={mid} y2={mid} />
                {(sideLabels || namesAbove) && <text
                  className="chart__file"
                  x={sideLabels ? labelWidth - 12 : 0}
                  y={sideLabels ? mid : lane.y + 11}
                  textAnchor={sideLabels ? 'end' : 'start'}
                  dominantBaseline={sideLabels ? 'central' : 'auto'}
                >
                  {slash >= 0 && <tspan className="chart__dir">{lane.path.slice(0, slash + 1)}</tspan>}
                  {lane.path.slice(slash + 1)}
                </text>}
                {fileHolder && (
                  <rect
                    className="chart__filehold"
                    x={lane.trackX - 3}
                    y={lane.blockY - 3}
                    width={lane.trackWidth + 6}
                    height={blockHeight + 6}
                    stroke={agentColor(colorOf(state, fileHolder.agent))}
                  />
                )}
              </g>
            );
          })}

          {layout.blocks.map((block) => {
            const claim = holderOf(state, block.id);
            const activity = state.activity[block.id];
            const painter = byEditor ? activity?.lastAgent : claim?.agent;
            const color = painter ? colorOf(state, painter) : -1;
            const overlap = byEditor && activity !== undefined && activity.editors.length > 1;
            const queue = state.queues[block.id];
            const classes = ['chart__seat'];
            if (claim) classes.push('is-held');
            if (contested.has(block.id)) classes.push('is-contested');
            if (active === block.id) classes.push('is-active');
            return (
              <g
                key={block.id}
                id={`seat-${block.id}`}
                className={classes.join(' ')}
                role={compact ? undefined : 'img'}
                aria-label={compact ? undefined : describeBlock(state, block.id)}
                onMouseEnter={compact ? undefined : () => setActive(block.id)}
                onClick={compact ? undefined : () => setActive(block.id)}
              >
                <rect
                  className="chart__block"
                  x={block.x}
                  y={block.y}
                  width={block.w}
                  height={block.h}
                  rx={1.5}
                  style={painter ? { fill: agentColor(color) } : undefined}
                />
                {overlap && (
                  <rect className="chart__overlap" x={block.x} y={block.y} width={block.w} height={block.h} rx={1.5} fill={`url(#${hatchId})`} />
                )}
                {claim && (
                  <rect
                    key={claim.since}
                    className="chart__tab"
                    x={block.x}
                    y={block.y - TAB_HEIGHT}
                    width={Math.min(block.w, 11)}
                    height={TAB_HEIGHT}
                  />
                )}
                {painter && !overlap && block.w >= 15 && block.h >= 12 && (
                  <text
                    className="chart__glyph"
                    x={block.x + block.w / 2}
                    y={block.y + block.h / 2}
                    style={{ fill: onAgentColor(color) }}
                  >
                    {agentGlyph(painter)}
                  </text>
                )}
                {activity && fresh(activity.lastAt) && (
                  <rect key={activity.edits} className="chart__edit" x={block.x} y={block.y} width={block.w} height={block.h} rx={1.5} />
                )}
                {inPass.has(block.id) && (
                  <rect className="chart__inpass" x={block.x - 2} y={block.y - 2} width={block.w + 4} height={block.h + 4} rx={3} />
                )}
                {suggested.has(block.id) && !claim && (
                  <rect className="chart__suggest" x={block.x - 2} y={block.y - 2} width={block.w + 4} height={block.h + 4} rx={3} />
                )}
                {queue?.slice(0, 4).map((agent, index) => (
                  <circle
                    key={agent}
                    className="chart__waiting"
                    cx={block.x + 3 + index * 6}
                    cy={block.y + block.h + 4}
                    r={2.2}
                    style={{ fill: agentColor(colorOf(state, agent)) }}
                  />
                ))}
                {denial && contested.has(block.id) && (
                  <rect
                    key={denial.seq}
                    className="chart__bounce"
                    x={block.x}
                    y={block.y}
                    width={block.w}
                    height={block.h}
                    rx={1.5}
                    style={{ stroke: agentColor(colorOf(state, denial.agent)) }}
                  />
                )}
              </g>
            );
          })}

          <g className="chart__links" aria-hidden="true">
            {links.map((link) => {
              const a = layout.byId.get(link.entity);
              const b = layout.byId.get(link.coupled);
              if (!a || !b) return null;
              return <path key={link.seq} className="chart__link" d={linkPath(a, b)} />;
            })}
          </g>

          {activeRect && (
            <rect
              className="chart__focus"
              x={activeRect.x - 2.5}
              y={activeRect.y - 2.5}
              width={activeRect.w + 5}
              height={activeRect.h + 5}
              rx={3}
            />
          )}
        </svg>
      )}

      {/* A block the reader is inspecting wins: two notes stacked on each other read as neither. */}
      {denial && denialRect && !(active && !compact) && (
        <DenialNote key={denial.seq} state={state} denial={denial} rect={denialRect} width={layout.width} minLeft={labelWidth} compact={compact} />
      )}
      {!compact && active && activeRect && <SeatNote state={state} id={active} rect={activeRect} width={layout.width} minLeft={labelWidth} />}
    </div>
  );
});

/** Places a note above or below a block, kept inside the chart and clear of the file names. */
function notePosition(rect: BlockRect, width: number, noteWidth: number, minLeft: number): CSSProperties {
  const left = Math.max(Math.min(minLeft, width - noteWidth), Math.min(rect.x + rect.w / 2 - noteWidth / 2, width - noteWidth));
  const below = rect.y < 96;
  return below
    ? { left, top: rect.y + rect.h + TAB_HEIGHT + 10, width: noteWidth }
    : { left, bottom: `calc(100% - ${rect.y + TAB_HEIGHT - 10}px)`, width: noteWidth };
}

interface DenialNoteProps {
  state: ViewState;
  denial: Denial;
  rect: BlockRect;
  width: number;
  minLeft: number;
  compact: boolean;
}

function DenialNote({ state, denial, rect, width, minLeft, compact }: DenialNoteProps) {
  const holder = denial.holders[0];
  const noteWidth = Math.min(compact ? 230 : 300, width);
  return (
    <div className="chart__note chart__note--denial" style={notePosition(rect, width, noteWidth, minLeft)} role="status">
      <p className="chart__note-line">
        <AgentTag name={denial.agent} color={colorOf(state, denial.agent)} />
        <span>
          <strong>Already called</strong>
          {holder && (
            <>
              {' by '}
              <AgentTag name={holder.agent} color={colorOf(state, holder.agent)} /> {holder.agent}
            </>
          )}
        </span>
      </p>
      {denial.suggestions.length > 0 && (
        <p className="chart__note-try">
          Try <span className="mono">{shortName(denial.suggestions[0] ?? '')}</span>
          {denial.suggestions.length > 1 ? ` or ${denial.suggestions.length - 1} more` : ''} instead.
        </p>
      )}
    </div>
  );
}

function SeatNote({ state, id, rect, width, minLeft }: { state: ViewState; id: string; rect: BlockRect; width: number; minLeft: number }) {
  const entity = state.entities[id];
  const claim = holderOf(state, id);
  const queue = state.queues[id] ?? [];
  const activity = state.activity[id];
  if (!entity) return null;
  const noteWidth = Math.min(280, width);
  return (
    <div className="chart__note" style={notePosition(rect, width, noteWidth, minLeft)}>
      <p className="chart__note-name mono">{entity.name}</p>
      <p className="chart__note-meta">
        {entity.path}, {entity.lines > 0 ? `${entity.lines} lines` : 'size unknown'}
        {activity ? `, ${activity.edits} ${activity.edits === 1 ? 'edit' : 'edits'}` : ''}
      </p>
      {claim ? (
        <p className="chart__note-line">
          <AgentTag name={claim.agent} color={colorOf(state, claim.agent)} />
          <span>
            <strong>{claim.agent}</strong> has dibs{claim.intent ? `: ${claim.intent}` : ''}
          </span>
        </p>
      ) : (
        <p className="chart__note-meta">Nobody has dibs on it.</p>
      )}
      {activity && activity.editors.length > 0 && <p className="chart__note-meta">Edited by {activity.editors.join(', ')}</p>}
      {queue.length > 0 && <p className="chart__note-meta">In line: {queue.join(', ')}</p>}
    </div>
  );
}

/** What the marks on the chart mean. */
export function ChartLegend({ paint = 'holders' }: { paint?: 'holders' | 'editors' }) {
  if (paint === 'editors') {
    return (
      <ul className="chart-legend" aria-label="Legend">
        <li>
          <span className="chart-legend__seat" /> untouched
        </li>
        <li>
          <span className="chart-legend__seat chart-legend__seat--edited" /> edited by one agent
        </li>
        <li>
          <span className="chart-legend__seat chart-legend__seat--overlap" /> edited by two or more
        </li>
      </ul>
    );
  }
  return (
    <ul className="chart-legend" aria-label="Legend">
      <li>
        <span className="chart-legend__seat" /> free
      </li>
      <li>
        <span className="chart-legend__seat chart-legend__seat--held" /> dibs called
      </li>
      <li>
        <span className="chart-legend__seat chart-legend__seat--pass" /> in the gate
      </li>
      <li>
        <span className="chart-legend__dot" /> waiting in line
      </li>
      <li>
        <span className="chart-legend__link" /> heads-up
      </li>
      <li>
        <span className="chart-legend__seat chart-legend__seat--suggest" /> try this instead
      </li>
    </ul>
  );
}

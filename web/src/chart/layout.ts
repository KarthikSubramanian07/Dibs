/**
 * Geometry of the seating chart.
 *
 * Files are lanes. Functions are blocks along the lane, in source order, as
 * wide as they are long: one scale, pixels per line, is shared by every lane
 * so a block twice as wide is a function twice as long anywhere on the chart.
 * The scale is the largest one at which the longest lane still fits.
 *
 * Pure geometry, no DOM, so it can be tested and so the chart can draw
 * coupling links between blocks without measuring anything.
 */

import type { FileLane } from '../state/selectors';

export interface LayoutOptions {
  /** Total width in pixels. */
  width: number;
  /** Width of the column of file names on the left. Zero puts each name above its lane. */
  labelWidth: number;
  /** Height of a block. */
  blockHeight: number;
  /** Vertical space between lanes. */
  laneGap: number;
  /** Horizontal space between blocks. */
  blockGap: number;
  /** Narrowest a block may be drawn, so short functions stay visible and clickable. */
  minBlock: number;
  /** Height of the name row above a lane when `labelWidth` is zero. */
  labelRow: number;
}

export interface BlockRect {
  id: string;
  lane: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface LaneRect {
  path: string;
  /** Top of the lane, including its name row if it has one. */
  y: number;
  /** Top of the row of blocks. */
  blockY: number;
  /** Left edge of the first block. */
  trackX: number;
  /** Width the lane's blocks take up. */
  trackWidth: number;
}

export interface ChartLayout {
  width: number;
  height: number;
  /** Pixels per line of code. */
  scale: number;
  lanes: LaneRect[];
  blocks: BlockRect[];
  byId: Map<string, BlockRect>;
}

/** Line count assumed for an entity whose size is not known yet. */
export const UNKNOWN_LINES = 12;

const linesOf = (lines: number): number => (lines > 0 ? lines : UNKNOWN_LINES);

/** Width a lane needs at a given scale. */
function laneWidth(lane: FileLane, scale: number, options: LayoutOptions): number {
  let total = Math.max(0, lane.entities.length - 1) * options.blockGap;
  for (const entity of lane.entities) total += Math.max(options.minBlock, linesOf(entity.lines) * scale);
  return total;
}

/** The largest pixels-per-line at which every lane fits in `track` pixels. */
export function fitScale(lanes: FileLane[], track: number, options: LayoutOptions): number {
  let longest = 0;
  for (const lane of lanes) longest = Math.max(longest, lane.entities.reduce((sum, entity) => sum + linesOf(entity.lines), 0));
  if (longest === 0 || track <= 0) return 0;
  let lo = 0;
  let hi = track / longest;
  const fits = (scale: number) => lanes.every((lane) => laneWidth(lane, scale, options) <= track + 1e-6);
  if (fits(hi)) return hi;
  for (let i = 0; i < 40; i += 1) {
    const mid = (lo + hi) / 2;
    if (fits(mid)) lo = mid;
    else hi = mid;
  }
  return lo;
}

export function layoutChart(lanes: FileLane[], options: LayoutOptions): ChartLayout {
  const track = Math.max(0, options.width - options.labelWidth);
  const scale = fitScale(lanes, track, options);
  const labelRow = options.labelWidth > 0 ? 0 : options.labelRow;
  const pitch = labelRow + options.blockHeight + options.laneGap;
  const laneRects: LaneRect[] = [];
  const blocks: BlockRect[] = [];
  const byId = new Map<string, BlockRect>();

  lanes.forEach((lane, index) => {
    const y = index * pitch;
    const blockY = y + labelRow;
    const count = lane.entities.length;
    let gap = options.blockGap;
    let widths = lane.entities.map((entity) => Math.max(options.minBlock, linesOf(entity.lines) * scale));
    const natural = widths.reduce((sum, width) => sum + width, 0);
    // A lane with so many tiny functions that even minimum widths overflow is
    // squeezed evenly, and its gaps shrink so they never take more than a
    // quarter of the track.
    if (count > 0 && natural + (count - 1) * gap > track + 1e-6) {
      gap = count > 1 ? Math.min(gap, (track * 0.25) / (count - 1)) : 0;
      const squeeze = (track - (count - 1) * gap) / natural;
      widths = widths.map((width) => width * squeeze);
    }
    let x = options.labelWidth;
    lane.entities.forEach((entity, position) => {
      const rect: BlockRect = { id: entity.id, lane: index, x, y: blockY, w: widths[position] as number, h: options.blockHeight };
      blocks.push(rect);
      byId.set(entity.id, rect);
      x += rect.w + gap;
    });
    const used = count === 0 ? 0 : x - gap - options.labelWidth;
    laneRects.push({ path: lane.path, y, blockY, trackX: options.labelWidth, trackWidth: used });
  });

  return {
    width: options.width,
    height: lanes.length === 0 ? 0 : lanes.length * pitch - options.laneGap,
    scale,
    lanes: laneRects,
    blocks,
    byId,
  };
}

/**
 * The block to move to from `from` with an arrow key: left and right walk
 * along the lane, up and down jump to the block above or below.
 */
export function neighborBlock(layout: ChartLayout, from: string | null, key: 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown'): string | null {
  const current = from ? layout.byId.get(from) : undefined;
  if (!current) return layout.blocks[0]?.id ?? null;
  const index = layout.blocks.indexOf(current);
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    const next = layout.blocks[index + (key === 'ArrowRight' ? 1 : -1)];
    return next ? next.id : current.id;
  }
  const direction = key === 'ArrowDown' ? 1 : -1;
  const center = current.x + current.w / 2;
  for (let lane = current.lane + direction; lane >= 0 && lane < layout.lanes.length; lane += direction) {
    let best: BlockRect | undefined;
    let bestDistance = Infinity;
    for (const block of layout.blocks) {
      if (block.lane !== lane) continue;
      const distance = center < block.x ? block.x - center : center > block.x + block.w ? center - block.x - block.w : 0;
      if (distance < bestDistance) {
        best = block;
        bestDistance = distance;
      }
    }
    if (best) return best.id;
  }
  return current.id;
}

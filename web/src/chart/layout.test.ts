import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import type { EntityView } from '../state/reducer';
import type { FileLane } from '../state/selectors';
import { type LayoutOptions, UNKNOWN_LINES, fitScale, layoutChart, neighborBlock } from './layout';

const OPTIONS: LayoutOptions = { width: 900, labelWidth: 150, blockHeight: 20, laneGap: 8, blockGap: 2, minBlock: 5, labelRow: 16 };

function lane(path: string, sizes: number[]): FileLane {
  const entities: EntityView[] = sizes.map((lines, index) => ({
    id: `${path}#fn:f${index}`,
    path,
    kind: 'fn',
    name: `f${index}`,
    lines,
    startLine: index * 200 + 1,
    known: lines > 0,
  }));
  return { path, entities, lines: sizes.reduce((sum, size) => sum + size, 0) };
}

describe('layoutChart', () => {
  it('returns nothing for no files', () => {
    const layout = layoutChart([], OPTIONS);
    expect(layout.height).toBe(0);
    expect(layout.blocks).toEqual([]);
  });

  it('uses one scale for every lane and fills the track with the longest file', () => {
    const layout = layoutChart([lane('a.c', [100, 200, 300]), lane('b.c', [150])], OPTIONS);
    const track = OPTIONS.width - OPTIONS.labelWidth;
    expect(layout.lanes[0]!.trackWidth).toBeCloseTo(track, 3);
    const a0 = layout.byId.get('a.c#fn:f0')!;
    const a1 = layout.byId.get('a.c#fn:f1')!;
    const b0 = layout.byId.get('b.c#fn:f0')!;
    expect(a1.w / a0.w).toBeCloseTo(2, 6);
    expect(b0.w / a0.w).toBeCloseTo(1.5, 6);
    expect(a0.x).toBe(OPTIONS.labelWidth);
    expect(a1.x).toBeCloseTo(a0.x + a0.w + OPTIONS.blockGap, 6);
  });

  it('stacks lanes at a fixed pitch and puts names above lanes when there is no label column', () => {
    const side = layoutChart([lane('a.c', [10]), lane('b.c', [10])], OPTIONS);
    expect(side.lanes[1]!.y).toBe(OPTIONS.blockHeight + OPTIONS.laneGap);
    expect(side.lanes[1]!.blockY).toBe(side.lanes[1]!.y);
    expect(side.height).toBe(2 * OPTIONS.blockHeight + OPTIONS.laneGap);

    const top = layoutChart([lane('a.c', [10]), lane('b.c', [10])], { ...OPTIONS, labelWidth: 0 });
    expect(top.lanes[1]!.blockY).toBe(top.lanes[1]!.y + OPTIONS.labelRow);
    expect(top.blocks[0]!.x).toBe(0);
  });

  it('never draws a block narrower than the minimum while there is room', () => {
    const layout = layoutChart([lane('a.c', [1, 1, 2000])], OPTIONS);
    expect(layout.byId.get('a.c#fn:f0')!.w).toBe(OPTIONS.minBlock);
    expect(layout.lanes[0]!.trackWidth).toBeLessThanOrEqual(OPTIONS.width - OPTIONS.labelWidth + 1e-6);
  });

  it('gives an entity of unknown size a default width', () => {
    const layout = layoutChart([lane('a.c', [0, UNKNOWN_LINES])], OPTIONS);
    expect(layout.byId.get('a.c#fn:f0')!.w).toBeCloseTo(layout.byId.get('a.c#fn:f1')!.w, 6);
  });

  it('squeezes a lane whose minimum widths alone overflow', () => {
    const many = new Array<number>(400).fill(1);
    const layout = layoutChart([lane('a.c', many)], { ...OPTIONS, width: 400 });
    const last = layout.blocks.at(-1)!;
    expect(last.x + last.w).toBeLessThanOrEqual(400 + 1e-6);
  });

  it('keeps every block inside the track, in order, without overlap', () => {
    const lanesArb = fc.array(fc.array(fc.integer({ min: 0, max: 900 }), { maxLength: 30 }), { minLength: 1, maxLength: 20 });
    fc.assert(
      fc.property(lanesArb, fc.integer({ min: 240, max: 1600 }), fc.boolean(), (sizes, width, side) => {
        const options = { ...OPTIONS, width, labelWidth: side ? 120 : 0 };
        const input = sizes.map((list, index) => lane(`f${index}.c`, list));
        const layout = layoutChart(input, options);
        expect(layout.blocks).toHaveLength(sizes.reduce((sum, list) => sum + list.length, 0));
        let previous: { lane: number; end: number } | null = null;
        for (const block of layout.blocks) {
          expect(block.w).toBeGreaterThan(0);
          expect(block.x).toBeGreaterThanOrEqual(options.labelWidth - 1e-6);
          expect(block.x + block.w).toBeLessThanOrEqual(width + 1e-3);
          if (previous && previous.lane === block.lane) expect(block.x).toBeGreaterThanOrEqual(previous.end - 1e-6);
          previous = { lane: block.lane, end: block.x + block.w };
        }
        expect(fitScale(input, width - options.labelWidth, options)).toBe(layout.scale);
      }),
    );
  });

  it('never makes a longer function narrower than a shorter one in the same lane', () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 1, max: 500 }), { minLength: 2, maxLength: 25 }), (sizes) => {
        const layout = layoutChart([lane('a.c', sizes), lane('b.c', [700])], OPTIONS);
        const blocks = layout.blocks.filter((block) => block.lane === 0);
        for (let i = 0; i < sizes.length; i += 1) {
          for (let j = 0; j < sizes.length; j += 1) {
            if (sizes[i]! > sizes[j]!) expect(blocks[i]!.w).toBeGreaterThanOrEqual(blocks[j]!.w - 1e-9);
          }
        }
      }),
    );
  });
});

describe('neighborBlock', () => {
  const layout = layoutChart([lane('a.c', [100, 100, 100]), lane('empty.c', []), lane('b.c', [50, 250])], OPTIONS);

  it('starts at the first block', () => {
    expect(neighborBlock(layout, null, 'ArrowRight')).toBe('a.c#fn:f0');
    expect(neighborBlock(layout, 'gone', 'ArrowDown')).toBe('a.c#fn:f0');
  });

  it('walks along a lane and across lane ends', () => {
    expect(neighborBlock(layout, 'a.c#fn:f0', 'ArrowRight')).toBe('a.c#fn:f1');
    expect(neighborBlock(layout, 'a.c#fn:f2', 'ArrowRight')).toBe('b.c#fn:f0');
    expect(neighborBlock(layout, 'a.c#fn:f0', 'ArrowLeft')).toBe('a.c#fn:f0');
  });

  it('jumps to the block above or below, skipping empty lanes', () => {
    expect(neighborBlock(layout, 'a.c#fn:f2', 'ArrowDown')).toBe('b.c#fn:f1');
    expect(neighborBlock(layout, 'b.c#fn:f0', 'ArrowUp')).toBe('a.c#fn:f0');
    expect(neighborBlock(layout, 'b.c#fn:f0', 'ArrowDown')).toBe('b.c#fn:f0');
  });
});

import { describe, expect, it } from 'vitest';

import { holders, mapSnapshot, parseEntityId, parseEventLine } from './decode';

describe('mapSnapshot', () => {
  it('reads the map the way the coordinator sends it', () => {
    // The field names of GET /v1/map as simon writes them.
    const map = mapSnapshot({
      trunk: '4f2a9c1',
      branch: 'main',
      index_rev: '4f2a9c1',
      seq: 17,
      lease_ms: 120000,
      entities: [
        {
          id: 'src/a.c#fn:alpha',
          path: 'src/a.c',
          kind: 'fn',
          name: 'alpha',
          start_line: 3,
          end_line: 20,
          start_byte: 40,
          end_byte: 512,
          sig_hash: 'b3:aa',
          body_hash: 'b3:bb',
          refs: ['src/a.c#fn:beta'],
          holder: { agent: 'agent-1', intent: 'Tidy alpha', expires: '2026-12-10T08:02:00.000Z' },
        },
        { id: 'src/a.c#fn:beta', path: 'src/a.c', kind: 'fn', name: 'beta', start_line: 22, end_line: 30, refs: [], holder: null },
      ],
      edges: [{ from: 'src/a.c#fn:alpha', to: 'src/a.c#fn:beta' }],
      holders: [{ agent: 'agent-1', entity: 'src/a.c#fn:alpha', intent: 'Tidy alpha', granted: '2026-12-10T08:00:00.000Z', expires: '2026-12-10T08:02:00.000Z' }],
      queue: [{ position: 1, agent: 'agent-2', entities: ['src/a.c#fn:alpha'], intent: 'Also alpha', since: '2026-12-10T08:00:30.000Z' }],
      agents: [
        { agent: 'agent-1', model: 'model-a', color: 0, joined: '2026-12-10T07:59:00.000Z' },
        { agent: 'agent-2', model: '', color: 1, joined: '2026-12-10T07:59:30.000Z' },
      ],
    });
    expect(map.trunk).toBe('4f2a9c1');
    expect(map.seq).toBe(17);
    expect(map.entities.map((entity) => [entity.name, entity.start_line, entity.end_line])).toEqual([
      ['alpha', 3, 20],
      ['beta', 22, 30],
    ]);
    expect(map.edges).toEqual([['src/a.c#fn:alpha', 'src/a.c#fn:beta']]);
    expect(map.holders).toEqual([{ entity: 'src/a.c#fn:alpha', agent: 'agent-1', intent: 'Tidy alpha', expires_at: '2026-12-10T08:02:00.000Z' }]);
    expect(map.queue).toEqual([{ agent: 'agent-2', entities: ['src/a.c#fn:alpha'] }]);
    expect(map.agents).toEqual([
      { name: 'agent-1', color: 0, model: 'model-a' },
      { name: 'agent-2', color: 1, model: undefined },
    ]);
  });

  it('survives a value that is not a map', () => {
    expect(mapSnapshot(null)).toEqual({ entities: [] });
    expect(mapSnapshot({ entities: 'nope' }).entities).toEqual([]);
  });
});

describe('holders', () => {
  it('skips a blocker with no agent, which the coordinator sends for an entity nobody holds', () => {
    const list = holders({
      holders: [
        { entity: 'a.c#fn:x', agent: 'agent-1', intent: 'x', expires: '2026-12-10T08:02:00.000Z' },
        { entity: 'a.c#fn:y', agent: '', intent: '' },
      ],
    });
    expect(list).toEqual([{ entity: 'a.c#fn:x', agent: 'agent-1', intent: 'x', expires_at: '2026-12-10T08:02:00.000Z' }]);
  });
});

describe('parseEntityId', () => {
  it('splits an entity id and treats anything else as a whole file', () => {
    expect(parseEntityId('src/a.c#fn:alpha')).toEqual({ path: 'src/a.c', kind: 'fn', name: 'alpha' });
    expect(parseEntityId('src/a.c#file:*')).toEqual({ path: 'src/a.c', kind: 'file', name: '*' });
    expect(parseEntityId('README.md')).toEqual({ path: 'README.md', kind: 'file', name: '*' });
  });

  it('splits at the kind when the path or the name contains a hash', () => {
    expect(parseEntityId('p.js#method:A.#p')).toEqual({ path: 'p.js', kind: 'method', name: 'A.#p' });
    expect(parseEntityId('notes#1.txt#file:*')).toEqual({ path: 'notes#1.txt', kind: 'file', name: '*' });
    expect(parseEntityId('notes#1/p.js#method:A.#p')).toEqual({ path: 'notes#1/p.js', kind: 'method', name: 'A.#p' });
  });
});

describe('parseEventLine', () => {
  it('reads an event and drops lines that are not one', () => {
    expect(parseEventLine('{"seq":3,"ts":"2026-12-10T08:00:00.000Z","type":"claim.granted","agent":"agent-1","entities":["a.c#fn:x"],"data":{"intent":"x"}}')).toEqual({
      seq: 3,
      ts: '2026-12-10T08:00:00.000Z',
      type: 'claim.granted',
      agent: 'agent-1',
      entities: ['a.c#fn:x'],
      data: { intent: 'x' },
    });
    expect(parseEventLine('')).toBeUndefined();
    expect(parseEventLine('{"seq":"3"}')).toBeUndefined();
    expect(parseEventLine('not json')).toBeUndefined();
  });
});

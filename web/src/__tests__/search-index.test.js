import { expect, it, vi } from 'vitest';
import { createSearchIndex } from '../assets/search-index.js';

it('filters across pages and only materializes requested rows', () => {
  const rows = Array.from({ length: 110 }, (_, i) => ({
    name: 'Asset-' + i, modalities: ['fib', 'behavior'], subject_id: 110 - i,
    acquisition_start_time: new Date('2026-01-01T01:20:00Z'),
  }));
  const get = vi.fn(i => rows[i]);
  const index = createSearchIndex({
    numRows: rows.length, get,
    getChild: key => ({ get: i => rows[i][key], [Symbol.iterator]: () => rows.map(r => r[key]).values(), toArray: () => rows.map(r => r[key]) }),
  });
  expect(index.unique('modalities')).toEqual(['behavior', 'fib']);
  const result = index.matches({
    name: 'ASSET-10', modalities: 'fib, beh', acquisition_start_time: '01-01 01:20',
  }, ['Asset-10', 'Asset-109'], 'subject_id', 'asc');
  expect(result).toEqual([109, 10]);
  expect(get).not.toHaveBeenCalled();
  expect(index.row(result[0])).toBe(rows[109]);
  expect(index.matches({}, null, 'acquisition_start_time', 'desc')[0]).toBe(0);
});

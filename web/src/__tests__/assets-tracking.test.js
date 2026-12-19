// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../lib/registry.js', () => ({ ensureTable: vi.fn().mockResolvedValue() }));
vi.mock('../lib/charts.js', () => ({ buildInteractiveModalityHistogram: vi.fn(() => null) }));
vi.mock('../assets/query-builder.js', () => ({
  buildQueryBuilder: vi.fn(() => document.createElement('div')),
}));

import { TRACKING_CONFIG } from '../lib/tracking.js';
import { createAssetsView } from '../assets/view.js';

afterEach(() => {
  TRACKING_CONFIG.enabled = false;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it('logs settled filter changes with counts but no filter values, excluding sort changes', async () => {
  TRACKING_CONFIG.enabled = true;
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
  window.history.replaceState({}, '', '/search');
  const rows = [
    { name: 'asset-a', subject_id: '111', acquisition_start_time: '2026-01-01' },
    { name: 'asset-b', subject_id: '222', acquisition_start_time: '2026-01-02' },
  ];
  const coord = { query: async sql => sql.includes('ORDER BY acquisition_start_time') ? {
    numRows: rows.length, get: i => rows[i], getChild: key => ({
      [Symbol.iterator]: () => rows.map(row => row[key]).values(),
      toArray: () => rows.map(row => row[key]),
    }),
  } : { get: () => ({}), schema: { fields: [] }, numRows: 0 } };
  const view = createAssetsView(coord);
  document.body.appendChild(view);
  await vi.advanceTimersByTimeAsync(0);
  expect(view.querySelector('.assets-table')).not.toBeNull();
  expect(fetch).not.toHaveBeenCalled();

  const filter = view.querySelector('.col-filter[data-col="subject_id"]');
  filter.value = '111';
  filter.dispatchEvent(new Event('input', { bubbles: true }));
  filter.dispatchEvent(new Event('change', { bubbles: true }));
  await vi.advanceTimersByTimeAsync(500);
  expect(fetch).toHaveBeenCalledOnce();
  const event = JSON.parse(fetch.mock.lastCall[1].body);
  expect(event).toMatchObject({
    message: 'Search filters changed', filter_fields: ['subject_id'], result_count: 1,
  });
  expect(JSON.stringify(event)).not.toContain('111');

  view.querySelector('.col-label').click();
  await vi.advanceTimersByTimeAsync(500);
  expect(fetch).toHaveBeenCalledOnce();
});

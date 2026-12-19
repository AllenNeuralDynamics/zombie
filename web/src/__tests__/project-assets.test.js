// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { createProjectView } from '../project/view.js';
import { fetchAssetsWithSources } from '../lib/assets-table.js';
import { buildModalityHistogram } from '../lib/charts.js';

vi.mock('../lib/assets-table.js', () => ({
  fetchAssetsWithSources: vi.fn(),
  buildAssetsTable: () => document.createElement('table'),
}));
vi.mock('../lib/charts.js', () => ({ buildModalityHistogram: vi.fn(), modalityColor: () => '#000' }));
vi.mock('../lib/registry.js', () => ({ ensureTable: vi.fn() }));

it('uses one project inventory for the full count and the raw timeline', async () => {
  const assets = ['raw', null, 'derived'].map((data_level, i) => ({
    name: 'asset-' + i, data_level, subject_id: '42', acquisition_start_time: '2026-01-01',
  }));
  fetchAssetsWithSources.mockResolvedValue({ assets, sourceMap: {} });
  const coordinator = { query: async () => ({ schema: { fields: [] }, numRows: 0 }) };
  const view = createProjectView({ coordinator, embedded: true });
  view.loadProject('Test');
  await vi.waitFor(() => expect(view.querySelector('.project-info-card dd')?.textContent).toBe('3'));
  expect(fetchAssetsWithSources).toHaveBeenCalledOnce();
  expect(buildModalityHistogram.mock.calls[0][0]).toEqual(assets.slice(0, 2));
});

it('skips the source join for a combined project timeline', async () => {
  vi.clearAllMocks();
  const coordinator = { query: vi.fn().mockResolvedValue({ schema: { fields: [] }, numRows: 0 }) };
  const view = createProjectView({ coordinator, embedded: true, onSubjectClick: vi.fn() });
  view.loadProject('Test');
  await vi.waitFor(() => expect(buildModalityHistogram).toHaveBeenCalledOnce());
  expect(fetchAssetsWithSources).not.toHaveBeenCalled();
  expect(coordinator.query.mock.calls.filter(([sql]) => sql.includes('FROM asset_basics WHERE project_name ='))).toHaveLength(1);
});

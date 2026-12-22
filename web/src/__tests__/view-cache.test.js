import { expect, it, vi } from 'vitest';
import { fetchSubjectAssets, prepareViewCache } from '../combined/cache.js';
import { setMetadata } from '../lib/registry.js';

function setup(indexed = true) {
  const names = ['asset_basics', 'source_data'];
  if (indexed) names.push('asset_locator', 'subject_assets');
  const metadata = { acorns: names.map(name => ({
    name, type: 'metadata', columns: [],
    location: `s3://bucket/${name}${name === 'subject_assets' ? '/' : '.pqt'}`,
    partition_key: name === 'subject_assets' ? 'bucket_id' : null,
  })) };
  setMetadata(metadata);
  return { metadata, coord: { exec: vi.fn(), query: vi.fn() } };
}

function table(...rows) {
  return {
    numRows: rows.length,
    schema: { fields: Object.keys(rows[0] ?? {}).map(name => ({ name })) },
    getChild: key => ({ get: i => rows[i][key] }),
  };
}

it('loads one partition and retains all source names', async () => {
  const { metadata, coord } = setup();
  await prepareViewCache(coord, metadata, {}, new URLSearchParams('subject_id=42'));
  expect(coord.exec.mock.calls[0][0]).toContain('SELECT "subject_id", "project_name", "bucket_id"');
  expect(coord.exec.mock.calls[1][0]).toContain('VIEW "asset_basics"');
  coord.query.mockResolvedValueOnce(table({ bucket_id: 8n, n: 1n }))
    .mockResolvedValueOnce(table({ name: 'child', source_data: ['a', 'b'] }));
  const result = await fetchSubjectAssets(coord, '42', true);
  expect(result).toEqual({ assets: [{ name: 'child' }], sourceMap: { child: ['a', 'b'] } });
  expect(coord.query.mock.calls[1][0]).toContain("/subject_assets/bucket_id=8/data.pqt') WHERE subject_id = '42'");
  expect(coord.exec).toHaveBeenCalledTimes(2);
});

it('includes names for an asset deep link and uses the full table for projects or old caches', async () => {
  for (const [indexed, params, expected] of [
    [true, 'asset=link', '"bucket_id", "name"'],
    [true, 'project=Project', 'TABLE "asset_basics"'],
    [false, 'subject_id=42', 'TABLE "asset_basics"'],
  ]) {
    const { metadata, coord } = setup(indexed);
    await prepareViewCache(coord, metadata, {}, new URLSearchParams(params));
    expect(coord.exec.mock.calls[0][0]).toContain(expected);
  }
});

it('falls back to the full join for an incomplete partition', async () => {
  const { coord } = setup();
  coord.query.mockResolvedValueOnce(table({ bucket_id: 1, n: 1 }))
    .mockResolvedValueOnce(table())
    .mockResolvedValueOnce(table({ name: 'child', source_data: 'a' }, { name: 'child', source_data: 'b' }));
  const result = await fetchSubjectAssets(coord, '42', true);
  expect(coord.query.mock.calls[2][0]).toContain('FROM source_data');
  expect(result).toEqual({ assets: [{ name: 'child' }], sourceMap: { child: ['a', 'b'] } });
});

it('stops before the partition read after a subject change', async () => {
  const { coord } = setup();
  const controller = new AbortController();
  coord.query.mockResolvedValueOnce(table({ bucket_id: 1, n: 1 }));
  const request = fetchSubjectAssets(coord, '42', true, controller.signal);
  controller.abort();
  await request;
  expect(coord.query).toHaveBeenCalledOnce();
});

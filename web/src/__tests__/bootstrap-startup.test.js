// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { bootstrap } from '../lib/bootstrap.js';
import { fetchMetadata, registerEagerTables } from '../lib/metadata.js';

const getConnection = vi.hoisted(() => vi.fn());
vi.mock('@uwdata/vgplot', () => ({
  wasmConnector: () => ({ getConnection }),
  coordinator: () => ({ databaseConnector: vi.fn() }),
}));
vi.mock('../lib/metadata.js', () => ({
  fetchMetadata: vi.fn(),
  registerEagerTables: vi.fn().mockResolvedValue({ failures: [] }),
}));

it('starts the WASM connection before registry discovery completes', async () => {
  document.body.innerHTML = '<main id="app"></main>';
  let resolveRegistry;
  fetchMetadata.mockReturnValue(new Promise(resolve => { resolveRegistry = resolve; }));
  const view = vi.fn();
  const ready = bootstrap(view, { assetColumns: ['name'] });
  await vi.waitFor(() => expect(getConnection).toHaveBeenCalledOnce());
  expect(registerEagerTables).not.toHaveBeenCalled();
  resolveRegistry({ acorns: [] });
  await ready;
  expect(registerEagerTables.mock.calls[0][2].assetColumns).toEqual(['name']);
  expect(view).toHaveBeenCalledOnce();
});

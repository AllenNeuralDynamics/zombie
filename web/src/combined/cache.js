import { ACORN_COLUMN_CASTS, buildRegisterSql, registerEagerTables, s3PathToHttps } from '../lib/metadata.js';
import { getAcorn } from '../lib/registry.js';
import { queryRows } from '../lib/arrow.js';
import { fetchAssetsWithSources } from '../lib/assets-table.js';

export async function prepareViewCache(coord, metadata, options, params) {
  const locator = getAcorn('asset_locator');
  const basics = getAcorn('asset_basics');
  const partitions = getAcorn('subject_assets');
  if (locator && basics && partitions?.partition_key === 'bucket_id' &&
      !params.get('project') && !params.get('project_name')) {
    try {
      const columns = ['subject_id', 'project_name', 'bucket_id'];
      if (params.get('asset') && !params.get('subject_id')) columns.push('name');
      await coord.exec(buildRegisterSql(locator, {}, null, locator.name, columns));
      // Secondary viewers and project expansion can still query the complete inventory.
      await coord.exec(buildRegisterSql(basics, ACORN_COLUMN_CASTS.asset_basics, null, basics.name, undefined, 'VIEW'));
      return { failures: [], indexed: true };
    } catch (err) {
      console.warn('[View] Navigation index unavailable, loading full inventory.', err);
    }
  }
  return registerEagerTables(coord, metadata, options);
}

export async function fetchSubjectAssets(coord, subjectId, indexed, signal) {
  const where = `subject_id = '${subjectId.replace(/'/g, "''")}'`;
  if (indexed) {
    try {
      const [entry] = await queryRows(coord,
        `SELECT bucket_id, count(*) AS n FROM asset_locator WHERE ${where} GROUP BY bucket_id`);
      if (signal?.aborted) return;
      if (entry && Number.isSafeInteger(Number(entry.bucket_id))) {
        const base = s3PathToHttps(getAcorn('subject_assets').location).replace(/\/$/, '');
        const url = `${base}/bucket_id=${Number(entry.bucket_id)}/data.pqt`.replace(/'/g, "''");
        const rows = await queryRows(coord, `
          SELECT name, subject_id, acquisition_start_time::TIMESTAMPTZ::VARCHAR AS acquisition_start_time,
                 project_name, modalities, data_level, code_ocean, location, acquisition_type, source_data
          FROM read_parquet('${url}') WHERE ${where}
          ORDER BY acquisition_start_time::TIMESTAMPTZ DESC NULLS LAST`);
        if (signal?.aborted) return;
        if (rows.length === Number(entry.n)) {
          const sourceMap = Object.create(null);
          const assets = rows.map(({ source_data, ...asset }) => {
            if (source_data?.length) sourceMap[asset.name] = source_data;
            return asset;
          });
          return { assets, sourceMap };
        }
      }
    } catch (err) {
      console.warn('[View] Subject partition unavailable, using full inventory.', err);
    }
  }
  if (!signal?.aborted) return fetchAssetsWithSources(coord, where);
}

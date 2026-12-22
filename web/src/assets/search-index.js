import { filterText, uniqueColumnValues } from '../lib/utils.js';

// DuckDB returns acquisition_start_time DESC NULLS LAST. Keep that order for ties.
export function createSearchIndex(table) {
  const indices = Array.from({ length: table.numRows }, (_, i) => i);
  const textColumns = new Map();
  let order = indices;
  let sortCol = 'acquisition_start_time';
  let sortDir = 'desc';

  function matches(filters, names, col, dir) {
    if (col !== sortCol || dir !== sortDir) {
      sortCol = col;
      sortDir = dir;
      order = indices;
      if (col !== 'acquisition_start_time' || dir !== 'desc') {
        const values = table.getChild(col).toArray();
        const sign = dir === 'asc' ? 1 : -1;
        order = indices.slice().sort((i, j) => {
          const a = values[i] ?? '';
          const b = values[j] ?? '';
          return a < b ? -sign : a > b ? sign : 0;
        });
      }
    }
    let result = order;
    if (names) {
      const allowed = new Set(names);
      const column = table.getChild('name');
      result = result.filter(i => allowed.has(column.get(i)));
    }
    for (const [key, value] of Object.entries(filters)) {
      if (!value) continue;
      const needle = value.toLowerCase();
      if (!textColumns.has(key)) {
        const column = table.getChild(key);
        // A second filter on a narrow result can skip indexing the whole column.
        if (result.length < indices.length / 10) {
          result = result.filter(i => filterText(column.get(i)).includes(needle));
          continue;
        }
        textColumns.set(key, Array.from(column, filterText));
      }
      const text = textColumns.get(key);
      result = result.filter(i => text[i].includes(needle));
    }
    return result;
  }

  return {
    matches,
    row: i => table.get(i),
    unique: (key, limit) => uniqueColumnValues(table.getChild(key), {
      split: key === 'modalities' ? ',' : null, limit,
    }),
  };
}

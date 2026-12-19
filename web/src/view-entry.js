import { bootstrap } from './lib/bootstrap.js';
import { createCombinedView } from './combined/view.js';
import { prepareViewCache } from './combined/cache.js';
import { queryDocDb } from './lib/docdb.js';

const params = new URLSearchParams(window.location.search);
const subjectId = params.get('subject_id');
const controller = new AbortController();
let initialRecords = subjectId
  ? queryDocDb({ 'subject.subject_id': subjectId }, { signal: controller.signal })
  : null;
// The view consumes this rejection after bootstrap completes.
initialRecords?.catch(() => {});
let indexed = false;
bootstrap(coord => {
  const view = createCombinedView({ coordinator: coord, indexed, initialRecords, controller });
  initialRecords = null;
  return view;
}, {
  graceful: true,
  async registerTables(coord, metadata, options) {
    const result = await prepareViewCache(coord, metadata, options, params);
    indexed = result.indexed ?? false;
    return result;
  },
});

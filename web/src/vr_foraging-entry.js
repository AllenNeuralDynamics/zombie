import { overviewColumns } from './lib/platform-overview.js';
import { bootstrap } from './lib/bootstrap.js';
import { createVrForagingView } from './vr_foraging/view.js';

bootstrap((coord) => createVrForagingView(coord), { assetColumns: [...overviewColumns, 'subject_id', 'location', 'code_ocean'] });

import { imagingColumns } from './lib/platform-overview.js';
import { bootstrap } from './lib/bootstrap.js';
import { createFiberPhotometryView } from './fiber_photometry/view.js';

bootstrap((coord) => createFiberPhotometryView(coord), { assetColumns: [...imagingColumns, '_last_modified'] });

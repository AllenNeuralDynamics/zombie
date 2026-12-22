import { imagingColumns } from './lib/platform-overview.js';
import { bootstrap } from './lib/bootstrap.js';
import { createSmartSpimView } from './smartspim/view.js';

bootstrap((coord) => createSmartSpimView(coord), { assetColumns: imagingColumns });

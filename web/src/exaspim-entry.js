import { imagingColumns } from './lib/platform-overview.js';
import { bootstrap } from './lib/bootstrap.js';
import { createExaSpimView } from './exaspim/view.js';

bootstrap((coord) => createExaSpimView(coord), { assetColumns: imagingColumns });

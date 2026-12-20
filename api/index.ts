import { loadConfig } from '../server/config/env.js';
import { createAppRuntime } from '../server/app.js';

const config = loadConfig({
  AUTO_SYNC_ON_START: false,
});

const runtime = createAppRuntime(config);

export default runtime.app;

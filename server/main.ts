/** Process entry point: `node dist-server/main.js`. */
import { loadConfig } from './config';
import { createLogger } from './log';
import { createApp } from './app';

const config = loadConfig();
const log = createLogger(config.logLevel);

const app = await createApp(config, {
  log,
  onFatal: (err) => {
    log('error', 'fatal persistence error, exiting for crash recovery', { err: err instanceof Error ? err.message : String(err) });
    void app.stop().finally(() => process.exit(1));
  },
});
await app.start();

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.once(sig, () => {
    log('info', 'shutdown requested', { signal: sig });
    void app.stop().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
}

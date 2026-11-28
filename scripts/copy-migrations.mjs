// Ship SQL migrations next to the bundled server (dist-server/migrations).
import { cpSync } from 'node:fs';
cpSync('server/migrations', 'dist-server/migrations', { recursive: true });

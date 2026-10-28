// The bridge worker's entry: a worker thread does not inherit the parent's `--import tsx` hooks, so it
// registers tsx itself before loading worker.ts.
import { register } from 'tsx/esm/api';

register();
await import('./worker.ts');

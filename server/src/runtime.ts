import type { App } from './app.js';
import type { Worker } from './queue/worker.js';

export interface Runtime {
  worker: Worker;
}

/** Wires providers, orchestrator engine and worker. Completed in Phase 8 (fallback/engine). */
export async function createRuntime(_app: App): Promise<Runtime> {
  throw new Error('Orchestrator runtime is not available yet (implemented in Phase 8).');
}

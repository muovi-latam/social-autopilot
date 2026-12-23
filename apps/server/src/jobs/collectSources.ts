import type { Runtime } from '../runtime.js';

/** The scheduled collection run: every source of the brand, then the pending team notes. */
export const COLLECT_SOURCES_QUEUE = 'collect-sources';

export async function runCollectSources(runtime: Pick<Runtime, 'collect'>): Promise<void> {
  await runtime.collect();
}

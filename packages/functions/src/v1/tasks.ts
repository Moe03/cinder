// functions.tasks (v1, Cloud Tasks queues): not available on Cinder. Definitions load and are reported at startup.

import { unsupported } from "../definitions";

export function taskQueue(_options?: unknown) {
  return { onDispatch: (_h: unknown) => unsupported("functions.tasks.taskQueue().onDispatch", "Cloud Tasks queue functions are not available on Cinder") };
}

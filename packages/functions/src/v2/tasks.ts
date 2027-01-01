// firebase-functions/v2/tasks: Cloud Tasks queues do not exist on Cinder. Definitions load and are reported at startup.
import { unsupported, type UnsupportedFunctionDefinition } from "../definitions";

export function onTaskDispatched(..._args: unknown[]): UnsupportedFunctionDefinition {
  return unsupported("onTaskDispatched", "Cloud Tasks queue functions are not available on Cinder");
}

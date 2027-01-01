// firebase-functions/v2/pubsub: Pub/Sub topics do not exist on Cinder. Definitions load and are reported at startup.
import { unsupported, type UnsupportedFunctionDefinition } from "../definitions";

export function onMessagePublished(..._args: unknown[]): UnsupportedFunctionDefinition {
  return unsupported("onMessagePublished", "Pub/Sub topic triggers are not available on Cinder");
}

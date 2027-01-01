// firebase-functions/v2/database (Realtime Database): not available on Cinder. Definitions load and are reported at startup.
import { unsupported, type UnsupportedFunctionDefinition } from "../definitions";

const u = (api: string) => (..._args: unknown[]): UnsupportedFunctionDefinition => unsupported(api, "Realtime Database is not available on Cinder");
export const onValueCreated = u("onValueCreated");
export const onValueUpdated = u("onValueUpdated");
export const onValueDeleted = u("onValueDeleted");
export const onValueWritten = u("onValueWritten");

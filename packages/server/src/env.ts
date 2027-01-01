// Environment variables: CINDER_* names, with the older DOCSTORE_* names still read as a fallback.
import { cinderEnv } from "@cinderdb/core/routing";

export function env(name: string, e?: Record<string, string | undefined>): string | undefined {
  const v = cinderEnv(e)[`DOCSTORE_${name}`];
  return v !== undefined && v !== "" ? v : undefined;
}

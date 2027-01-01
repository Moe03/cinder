// functions.database (v1, Realtime Database): not available on Cinder. Definitions load and are reported at startup.

import { unsupported } from "../definitions";

const ref = (path: string) => {
  const u = (what: string) => (_h: unknown) => unsupported(`functions.database.ref(${JSON.stringify(path)}).${what}`, "Realtime Database is not available on Cinder");
  return { onCreate: u("onCreate"), onUpdate: u("onUpdate"), onDelete: u("onDelete"), onWrite: u("onWrite") };
};

export function _database() {
  return { ref, instance: (_name: string) => ({ ref }) };
}

export { ref };
export const instance = (_name: string) => ({ ref });

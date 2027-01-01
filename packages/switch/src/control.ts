// Operational controls for the switch (configuration in code, tests, admin endpoints, shutdown hooks).
// Not part of the firebase-admin API; import it from "@cinderdb/switch/control".

import { setSwitchOverrides as setOverridesRaw, type SwitchConfigInput as Input } from "./lib/config";
import { patchAllApps } from "./lib/entry";

/** Replace the code-level overrides (undefined clears them). Existing apps are patched if needed. */
export function setSwitchOverrides(input: Input | undefined): void {
  setOverridesRaw(input);
  patchAllApps();
}

/**
 * Configure the switch from code with a typed options object. Same as setSwitchOverrides: these values win
 * over the environment and the config file. Call it before the first getFirestore() for a static setup.
 */
export const configureSwitch: (options: Input | undefined) => void = setSwitchOverrides;

export { getConfig, refreshConfig, modeFor, readSourceFor, mirrorEnabledFor, type SwitchConfig, type SwitchConfigInput, type Mode, type ReadSource, type KillSwitch, type MirrorAwait, type CollectionRule } from "./lib/config";
export { flushMirrors, retryMirrorFailures, startRetryWorker, stopRetryWorker, setMirrorFault, syncPaths, MIRROR_META_COLLECTION, LEGACY_MIRROR_COLLECTION, MIRROR_VERSIONS_TABLE, metaDocId, migrateMirrorVersions, readMirrorVersion, mirrorVersionsDdl, type MirrorVersion } from "./lib/mirror";
export { listFailures, makeAllDue, closeQueue, QUEUE_DDL } from "./lib/failures";
export { setDocstoreFactory, docstoreFor, installDocstoreCompat, type DocstoreHandle } from "./lib/docstore";
export { flushShadowReads, shadowSummary, resetShadowSummary } from "./lib/reads";
export { stats as switchStats, getSwitchStats, resetStats, excluded as excludedFirestores, setSwitchLogger, resetSwitchProject, type SwitchStats } from "./lib/state";
export { hooksInstalled } from "./lib/hooks";
export { authMode, setAuthProvider, DEFAULT_AUTH_MODULE, type AuthProvider } from "./lib/entry";
export { canonical, canonicalString, diffFields } from "./lib/convert";
export { fallbackUsed as realSdkPathFallbacks, realAdminDir } from "./lib/real-path";

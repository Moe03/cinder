// @cinderdb/cli: the `cinder migrate` flow as a library (the bins are src/bin.ts and src/migrate-bin.ts).
export { main as migrateMain, parseArgv } from "./migrate/cli";
export { CONFIG_FILE, WORK_DIR, defaultConfig, loadConfig, saveConfig, validateConfig, rehearsalOf, workDir, type MigrateConfig, type MigrateMode } from "./migrate/config";
export { Ctx, consoleOutput, type Flags, type Output } from "./migrate/context";
export { detectProject, type DetectedProject } from "./migrate/project";
export { runFlow, runStep, type RunResult, type RunFlowOptions } from "./migrate/runner";
export { ALL_STEPS, STEP_ORDER, StateStore, emptyState, type MigrateState, type StepName, type StepState, type StepStatus } from "./migrate/state";
export { STEPS, StepFailure, type StepDef, type StepOutcome } from "./migrate/steps";
export { authCommands, exportCommands, formatBlocks, provisionCommands, teardownCommands, type CommandBlock } from "./migrate/gcloud";
export { emulatorFakePassword, exportEmulatorUsers, parseHashConfig, readHashConfig } from "./migrate/sources";

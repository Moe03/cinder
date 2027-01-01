// See vitest.wrap.mjs: the page's __FIREBASE_DEFAULTS__ (emulator hosts) and the variables the suite reads from
// process.env, set before any SDK module loads.
if (__CINDER_FIREBASE_DEFAULTS__) globalThis.__FIREBASE_DEFAULTS__ = __CINDER_FIREBASE_DEFAULTS__;
globalThis.process ??= { env: {} };
globalThis.process.env ??= {};
Object.assign(globalThis.process.env, __CINDER_PAGE_ENV__);

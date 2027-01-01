// Preloaded into firebase-tools' src/emulator/auth/*.spec.ts: createApp() of ../server gives the address of a running
// Cinder dev stack instead of the Auth emulator's Express app, so every supertest request goes to Cinder over HTTP.
// The suite clears its state map before each test; that becomes the emulator's "clear all accounts" call. The state of
// the clock is the one thing that cannot follow: the suite freezes time in its own process, Cinder runs on real time.
const Module = require("node:module");
const { execFileSync } = require("node:child_process");
const base = process.env.CINDER_AUTH_URL;
const load = Module._load;
Module._load = function (request, parent, ...rest) {
  if (request === "../server" && /emulator[\\/]auth[\\/]testing[\\/]setup\.ts$/.test(parent?.filename ?? "")) {
    return {
      createApp: async (project, _mode, states) => {
        const clear = states.clear.bind(states);
        states.clear = () => {
          clear();
          execFileSync("curl", ["-sS", "-m", "10", "-X", "DELETE", "-H", "Authorization: Bearer owner", `${base}/emulator/v1/projects/${project}/accounts`]);
        };
        return base;
      },
    };
  }
  return load.call(this, request, parent, ...rest);
};

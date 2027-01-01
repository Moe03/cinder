// Config for cinder (packages/server): the gateway, REST API and health check on one port.
//
//   CINDER_DATABASE_URL=postgres://postgres:postgres@localhost:5432/cinder \
//     bun ../../packages/cli/src/bin.ts db migrate --config cinder.config.ts
//   CINDER_DATABASE_URL=postgres://postgres:postgres@localhost:5432/cinder \
//     bun ../../packages/cli/src/bin.ts serve --config cinder.config.ts
//
// Once @cinderdb/server is installed from npm, the command is `cinder --config cinder.config.ts`.

import { guestbookRules } from "./policy";

export default {
  rules: guestbookRules,

  // DEMO ONLY: there is no sign-in in this example. Each browser makes up a random guest id and sends it as its
  // token, and we trust it. A real app leaves `authenticate` out and sets CINDER_AUTH_JWKS_URL (with
  // CINDER_AUTH_ISSUER and CINDER_AUTH_AUDIENCE), so the server verifies real ID tokens (see docs/auth.md).
  authenticate: async (token: string | undefined) =>
    token && /^[A-Za-z0-9_-]{16,64}$/.test(token) ? { uid: `guest-${token}`, claims: {} } : null,

  // A browser without a token gets an anonymous session; the rules above still decide what it may do.
  allowAnonymous: true,
};

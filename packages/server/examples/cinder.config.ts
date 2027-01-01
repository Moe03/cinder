// Example config for cinder: a blog with the example rules from @cinderdb/policy. Browser tokens are
// verified as JWTs against CINDER_AUTH_JWKS_URL (no authenticate here), so any OIDC provider or @cinderdb/auth works.
//
//   CINDER_DATABASE_URL=postgres://... CINDER_AUTH_JWKS_URL=https://auth.example.com/api/auth/jwks \
//   CINDER_AUTH_ISSUER=https://auth.example.com CINDER_AUTH_AUDIENCE=my-app \
//   cinder db migrate --config ./cinder.config.ts && cinder serve --config ./cinder.config.ts

import { singleFieldIndex } from "@cinderdb/core";
import { blogRules } from "../../policy/examples/blog-policy";
import { defineConfig } from "../src/config";

export default defineConfig({
  rules: blogRules,
  extraIndexes: [singleFieldIndex("posts", "createdAt", "DESCENDING")],
});

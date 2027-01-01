// Config for the polyglot conformance run (run-polyglot.ts): `cinder serve --roles all` with the wire role, the way
// the Firebase emulators serve the official server SDKs. The SDKs under test are trusted servers (Bearer owner from
// FIRESTORE_EMULATOR_HOST, credential-less admin calls from loopback), so the empty rules only matter for the client
// sign-in flows the suites drive through the Identity Toolkit. Synthetic data only.
import { readFileSync } from "node:fs";

// The throwaway service account the runner generates for firebase-admin-python (it signs custom tokens with it).
const saFile = process.env.CINDER_CONF_SERVICE_ACCOUNT_FILE;
const signer = saFile ? [JSON.parse(readFileSync(saFile, "utf8"))] : [];

export default {
  // The named databases the suites use next to (default), as they would exist in a real project: python-firestore's
  // system tests (SYSTEM_TESTS_DATABASE, ENTERPRISE_DATABASE) and firebase-admin-python's integration tests.
  databases: {
    "(default)": "public",
    "system-tests-named-db": "docstore_system_tests_named_db",
    "enterprise-db-native": "docstore_enterprise_db_native",
    "testing-database": "docstore_testing_database",
  },
  rules: [],
  auth: { options: { rateLimit: false, passwordSignUp: true } },
  wire: { customTokenSigners: signer },
};

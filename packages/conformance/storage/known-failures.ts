// Failures of the official suites that are not Cinder bugs, with the reason, by suite and full test name ("*": every
// failing test of that suite).
// The runner copies the reason next to the failure in results/storage.json; see reports/wp-conf-storage-notes.md.
export const KNOWN_FAILURES: Record<string, Record<string, string>> = {
  "js-sdk": {
    "FirebaseStorage Exp can get download URL":
      "the test expects the production host (https://firebasestorage.googleapis.com/...); in emulator mode getDownloadURL builds the URL " +
      "from the emulator host, so the URL is http://127.0.0.1:24098/v0/b/.../o/public%2Fnode%2Fexp-downloadurl?alt=media&token=... " +
      "(correct, and it downloads); the test fails the same way against the Firebase Storage emulator",
  },
  "js-sdk-compat": {
    "*":
      "every test signs in with firebase.auth(app).signInAnonymously() from @firebase/auth-compat, which in Node does not read the " +
      "emulator host from __FIREBASE_DEFAULTS__ (only the modular getAuth() does) and the suite has no other emulator switch, so sign-in " +
      "goes to identitytoolkit.googleapis.com (refused by the harness) before any storage call; the same happens against the Firebase emulators",
  },
  "admin-node": {
    "admin.storage getDownloadUrl returns a download URL":
      "the test reads the object's Firebase metadata from the hard-coded production endpoint https://firebasestorage.googleapis.com/v0 " +
      "(getFirebaseMetadata is called with that literal, not STORAGE_EMULATOR_HOST), so it cannot pass against any emulator; " +
      "the harness refuses non-loopback connections. getDownloadURL itself works against Cinder (it uses STORAGE_EMULATOR_HOST).",
  },
  "gcs-system": {
    "Common Service should send a request and receive a response":
      "client-only test against its own mock server on port 8118 (Cinder is not involved); the client asks oauth2.googleapis.com for a token first, " +
      "which needs Google credentials and is refused by the harness, so the callback never fires",
    "pack-n-play tests ESM module": "client-only packaging test (Cinder is not involved): it installs the packed library from the npm registry, which a run without network cannot reach",
    "pack-n-play tests CJS module": "client-only packaging test (Cinder is not involved): it installs the packed library from the npm registry, which a run without network cannot reach",
    "Common Service should retry a request": "client-only test; port 8118 is still held by the mock server of the previous test, which timed out",
    "resumable-upload should work":
      "kitchen.ts drives src/resumable-upload.ts, which always fetches an OAuth token from oauth2.googleapis.com (it ignores STORAGE_EMULATOR_HOST's no-auth mode); needs real Google credentials",
    "resumable-upload should resume an interrupted upload": "same as 'should work' (OAuth token from Google), the failure then surfaces as a callback TypeError inside the test",
    "resumable-upload should create an upload URI": "same as 'should work': createURI fetches an OAuth token from oauth2.googleapis.com",
  },
};

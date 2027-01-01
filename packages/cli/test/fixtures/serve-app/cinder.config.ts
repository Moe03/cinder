// Config for the `cinder serve` events test: auth, storage and functions roles in one process.
// Database, secrets and storage folder come from the environment the test sets.
export default {
  functions: "./functions",
  auth: { options: { rateLimit: false, passwordSignUp: true } },
  storage: {
    authorize: ({ auth, path }: { auth: { uid: string } | null; path: string }) => !!auth && path.startsWith(`users/${auth.uid}/`),
  },
};

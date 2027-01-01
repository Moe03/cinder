// Edge-safe constants (no imports), shared by the server, the admin SDK and the remote client.

/** Default project id: the `aud` of ID tokens. Set your own with `projectId` / CINDER_AUTH_PROJECT_ID. */
export const DEFAULT_PROJECT_ID = "cinder";
/** Where Better Auth is mounted. */
export const DEFAULT_BASE_PATH = "/api/auth";

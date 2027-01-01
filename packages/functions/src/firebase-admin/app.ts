// firebase-admin/app for code that runs on the cinder-functions host: initializeApp() and friends keep their
// shapes, while Firestore, Auth and Storage come from Cinder (@cinderdb/admin, @cinderdb/auth/admin,
// @cinderdb/storage/admin, configured from the environment). Credentials are accepted and ignored.

export interface AppOptions {
  credential?: Credential;
  projectId?: string;
  storageBucket?: string;
  databaseURL?: string;
  serviceAccountId?: string;
  [k: string]: unknown;
}

export interface Credential {
  getAccessToken(): Promise<{ access_token: string; expires_in: number }>;
}

export interface App {
  readonly name: string;
  readonly options: AppOptions;
}

class AppError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "FirebaseAppError";
  }
}

const DEFAULT = "[DEFAULT]";
const apps = new Map<string, App>();

export const SDK_VERSION = "cinder";

export function initializeApp(options: AppOptions = {}, name: string = DEFAULT): App {
  if (typeof name !== "string" || !name) throw new AppError("app/invalid-app-name", `Invalid Firebase app name "${name}" provided.`);
  if (apps.has(name)) {
    throw new AppError(
      "app/duplicate-app",
      name === DEFAULT
        ? "The default Firebase app already exists. This means you called initializeApp() more than once without providing an app name as the second argument."
        : `Firebase app named "${name}" already exists.`
    );
  }
  const app: App = { name, options: { ...options } };
  apps.set(name, app);
  return app;
}

export function getApp(name: string = DEFAULT): App {
  const app = apps.get(name);
  if (!app) {
    throw new AppError(
      "app/no-app",
      name === DEFAULT
        ? "The default Firebase app does not exist. Make sure you call initializeApp() before using any of the Firebase services."
        : `Firebase app named "${name}" does not exist.`
    );
  }
  return app;
}

export function getApps(): App[] {
  return [...apps.values()];
}

export async function deleteApp(app: App): Promise<void> {
  apps.delete(app.name);
}

const noCredential: Credential = {
  async getAccessToken() {
    throw new AppError("app/invalid-credential", "Google credentials are not used on Cinder");
  },
};

export function cert(_serviceAccount: unknown, _httpAgent?: unknown): Credential {
  return noCredential;
}
export function applicationDefault(_httpAgent?: unknown): Credential {
  return noCredential;
}
export function refreshToken(_refreshToken: unknown, _httpAgent?: unknown): Credential {
  return noCredential;
}

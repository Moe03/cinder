/**
 * `firebase/compat/auth` for cinder: `firebase.auth()`, `onAuthStateChanged`, email and password, custom tokens,
 * email links, popups, password reset, `firebase.auth.GoogleAuthProvider` / `EmailAuthProvider` and
 * `firebase.auth.Auth.Persistence`.
 *
 *   import firebase from "@cinderdb/compat/app";
 *   import "@cinderdb/compat/auth";
 *   firebase.auth().onAuthStateChanged((user) => ...);
 *   await firebase.auth().signInWithEmailAndPassword(email, password);
 *
 * `firebase.auth()` wraps `getAuth(app)` of `@cinderdb/auth/web` (`_delegate`): the compat and the modular API
 * share one session, and the app's Firestore and Storage send its ID token.
 *
 * Calls that `@cinderdb/auth/web` does not provide yet (anonymous, redirect and phone sign-in, account linking,
 * `fetchSignInMethodsForEmail`, `checkActionCode`) are forwarded as soon as it exports them, and until then
 * reject with `auth/operation-not-allowed`, the code Firebase uses for a sign-in method that is turned off.
 */
import * as authWeb from "@cinderdb/auth/web";
import firebase, { _modularApp, _registerCompatService, type FirebaseApp } from "./app";

export type IdTokenResult = authWeb.IdTokenResult;
export type UserInfo = authWeb.UserInfo;
export type AuthCredential = authWeb.AuthCredential;
export type ActionCodeSettings = authWeb.ActionCodeSettings;
export type AuthError = authWeb.AuthError;

export interface AdditionalUserInfo {
  isNewUser: boolean;
  profile: Record<string, unknown> | null;
  providerId: string | null;
  username?: string | null;
}

/** The v8 `UserCredential`: user, credential, operation type and additional user info. */
export interface UserCredential {
  user: User | null;
  credential: AuthCredential | null;
  operationType?: string | null;
  additionalUserInfo?: AdditionalUserInfo | null;
}

export interface AuthProvider {
  readonly providerId: string;
}

export type Observer<T> = { next?: (value: T) => void; error?: (error: authWeb.AuthError) => void; complete?: () => void };

export interface ActionCodeInfo {
  data: { email?: string | null; previousEmail?: string | null; multiFactorInfo?: unknown };
  operation: string;
}

type Persistence = "local" | "session" | "none";

function unsupported(name: string): authWeb.AuthError {
  return new authWeb.AuthError(
    "auth/operation-not-allowed",
    `Firebase: ${name}() is not supported by this version of @cinderdb/auth (auth/operation-not-allowed).`
  );
}

/** A function of `@cinderdb/auth/web` that may not exist in this version. */
function optional(name: string): ((...args: any[]) => any) | null {
  const fn = (authWeb as Record<string, unknown>)[name];
  return typeof fn === "function" ? (fn as (...args: any[]) => any) : null;
}

async function callOptional<T>(name: string, ...args: unknown[]): Promise<T> {
  const fn = optional(name);
  if (!fn) throw unsupported(name);
  return (await fn(...args)) as T;
}

// ---------------------------------------------------------------------------
// User
// ---------------------------------------------------------------------------

const users = new WeakMap<authWeb.User, User>();

function wrapUser(u: authWeb.User | null | undefined): User | null {
  if (!u) return null;
  let w = users.get(u);
  if (!w) users.set(u, (w = new User(u)));
  return w;
}

function credential(cred: authWeb.UserCredential | null, opts: { isNewUser?: boolean } = {}): UserCredential {
  if (!cred) return { user: null, credential: null, operationType: null, additionalUserInfo: null };
  const meta = cred.user.metadata;
  const isNewUser = opts.isNewUser ?? (!!meta.creationTime && meta.creationTime === meta.lastSignInTime);
  return {
    user: wrapUser(cred.user),
    credential: null,
    operationType: cred.operationType,
    additionalUserInfo: { isNewUser, profile: null, providerId: cred.providerId },
  };
}

/** v8 `ConfirmationResult`: `confirm(code)` resolves a v8 `UserCredential`. */
export interface ConfirmationResult {
  readonly verificationId: string;
  confirm(verificationCode: string): Promise<UserCredential>;
}

function wrapConfirmation(r: authWeb.ConfirmationResult, opts: { isNewUser?: boolean } = {}): ConfirmationResult {
  return {
    verificationId: r.verificationId,
    confirm: async (code: string) => credential(await r.confirm(code), opts),
  };
}

/** A compat `RecaptchaVerifier` (or any verifier) as the modular API takes it. */
function modularVerifier(v: unknown): authWeb.ApplicationVerifier | undefined {
  if (v instanceof RecaptchaVerifier) return v._delegate;
  return (v ?? undefined) as authWeb.ApplicationVerifier | undefined;
}

/** `firebase.User`, a wrapper of the modular `User` (the same wrapper for the same user every time). */
export class User {
  constructor(/** @internal */ readonly _delegate: authWeb.User) {}

  get uid(): string {
    return this._delegate.uid;
  }
  get email(): string | null {
    return this._delegate.email;
  }
  get emailVerified(): boolean {
    return this._delegate.emailVerified;
  }
  get displayName(): string | null {
    return this._delegate.displayName;
  }
  get photoURL(): string | null {
    return this._delegate.photoURL;
  }
  get phoneNumber(): string | null {
    return this._delegate.phoneNumber;
  }
  get providerId(): string {
    return this._delegate.providerId;
  }
  get isAnonymous(): boolean {
    return this._delegate.isAnonymous;
  }
  get tenantId(): string | null {
    return this._delegate.tenantId;
  }
  get refreshToken(): string {
    return this._delegate.refreshToken;
  }
  get providerData(): UserInfo[] {
    return this._delegate.providerData;
  }
  get metadata(): { creationTime?: string; lastSignInTime?: string } {
    return this._delegate.metadata;
  }

  getIdToken(forceRefresh?: boolean): Promise<string> {
    return this._delegate.getIdToken(forceRefresh);
  }
  getIdTokenResult(forceRefresh?: boolean): Promise<IdTokenResult> {
    return this._delegate.getIdTokenResult(forceRefresh);
  }
  reload(): Promise<void> {
    return this._delegate.reload();
  }
  delete(): Promise<void> {
    return this._delegate.delete();
  }
  updateProfile(profile: { displayName?: string | null; photoURL?: string | null }): Promise<void> {
    return authWeb.updateProfile(this._delegate, profile);
  }
  updatePassword(newPassword: string): Promise<void> {
    return authWeb.updatePassword(this._delegate, newPassword);
  }
  updateEmail(newEmail: string): Promise<void> {
    return authWeb.updateEmail(this._delegate, newEmail);
  }
  verifyBeforeUpdateEmail(newEmail: string, actionCodeSettings?: ActionCodeSettings | null): Promise<void> {
    return authWeb.verifyBeforeUpdateEmail(this._delegate, newEmail, actionCodeSettings);
  }
  sendEmailVerification(actionCodeSettings?: ActionCodeSettings | null): Promise<void> {
    return authWeb.sendEmailVerification(this._delegate, actionCodeSettings);
  }
  async reauthenticateWithCredential(cred: AuthCredential): Promise<UserCredential> {
    return credential(await authWeb.reauthenticateWithCredential(this._delegate, cred), { isNewUser: false });
  }
  async reauthenticateWithPopup(provider: AuthProvider): Promise<UserCredential> {
    return credential(await authWeb.reauthenticateWithPopup(this._delegate, provider as authWeb.GoogleAuthProvider), { isNewUser: false });
  }
  async reauthenticateWithRedirect(provider: AuthProvider): Promise<void> {
    await callOptional("reauthenticateWithRedirect", this._delegate, provider);
  }
  async linkWithCredential(cred: AuthCredential): Promise<UserCredential> {
    return credential(await callOptional<authWeb.UserCredential>("linkWithCredential", this._delegate, cred), { isNewUser: false });
  }
  async linkWithPopup(provider: AuthProvider): Promise<UserCredential> {
    return credential(await callOptional<authWeb.UserCredential>("linkWithPopup", this._delegate, provider), { isNewUser: false });
  }
  async linkWithRedirect(provider: AuthProvider): Promise<void> {
    await callOptional("linkWithRedirect", this._delegate, provider);
  }
  async unlink(providerId: string): Promise<User> {
    return wrapUser(await callOptional<authWeb.User>("unlink", this._delegate, providerId))!;
  }
  async linkWithPhoneNumber(phoneNumber: string, applicationVerifier: unknown): Promise<ConfirmationResult> {
    return wrapConfirmation(await authWeb.linkWithPhoneNumber(this._delegate, phoneNumber, modularVerifier(applicationVerifier)), { isNewUser: false });
  }
  async reauthenticateWithPhoneNumber(phoneNumber: string, applicationVerifier: unknown): Promise<ConfirmationResult> {
    return wrapConfirmation(await authWeb.reauthenticateWithPhoneNumber(this._delegate, phoneNumber, modularVerifier(applicationVerifier)), { isNewUser: false });
  }
  updatePhoneNumber(phoneCredential: authWeb.PhoneAuthCredential): Promise<void> {
    return authWeb.updatePhoneNumber(this._delegate, phoneCredential);
  }
  /** `user.multiFactor` (a property in v8): the modular `multiFactor(user)`. */
  get multiFactor(): authWeb.MultiFactorUser {
    return authWeb.multiFactor(this._delegate);
  }
  toJSON(): object {
    return this._delegate.toJSON();
  }
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

function wrapListener(nextOrObserver: unknown, error?: unknown, completed?: unknown): authWeb.NextOrObserver<authWeb.User | null> {
  if (typeof nextOrObserver === "function") return (u) => (nextOrObserver as (u: User | null) => void)(wrapUser(u));
  if (nextOrObserver && typeof nextOrObserver === "object") {
    const o = nextOrObserver as Observer<User | null>;
    return { next: (u) => o.next?.(wrapUser(u)), error: o.error ? (e) => o.error!(e as authWeb.AuthError) : undefined };
  }
  void error;
  void completed;
  throw new authWeb.AuthError("auth/argument-error", "Firebase: onAuthStateChanged failed: First argument \"nextOrObserver\" must be a valid function or observer. (auth/argument-error).");
}

/** `firebase.auth.Auth`, a wrapper of the modular `Auth` of the same app. */
export class Auth {
  static readonly Persistence = { LOCAL: "local", SESSION: "session", NONE: "none" } as const;

  constructor(
    readonly app: FirebaseApp,
    /** @internal */ readonly _delegate: authWeb.Auth
  ) {}

  get name(): string {
    return this._delegate.name;
  }
  get currentUser(): User | null {
    return wrapUser(this._delegate.currentUser);
  }
  get languageCode(): string | null {
    return this._delegate.languageCode ?? null;
  }
  set languageCode(v: string | null) {
    this._delegate.languageCode = v;
  }
  get tenantId(): string | null {
    return this._delegate.tenantId;
  }
  set tenantId(v: string | null) {
    this._delegate.tenantId = v;
  }
  get settings(): { appVerificationDisabledForTesting: boolean } {
    return this._delegate.settings;
  }

  /** Resolves once the stored session has been checked. */
  authStateReady(): Promise<void> {
    return this._delegate.authStateReady();
  }

  onAuthStateChanged(nextOrObserver: Observer<User | null> | ((user: User | null) => void), error?: (error: authWeb.AuthError) => void, completed?: () => void): () => void {
    const errorCb = error ? (e: Error) => error(e as authWeb.AuthError) : undefined;
    return this._delegate.onAuthStateChanged(wrapListener(nextOrObserver, error, completed), errorCb);
  }

  onIdTokenChanged(nextOrObserver: Observer<User | null> | ((user: User | null) => void), error?: (error: authWeb.AuthError) => void, completed?: () => void): () => void {
    const errorCb = error ? (e: Error) => error(e as authWeb.AuthError) : undefined;
    return this._delegate.onIdTokenChanged(wrapListener(nextOrObserver, error, completed), errorCb);
  }

  async signInWithEmailAndPassword(email: string, password: string): Promise<UserCredential> {
    return credential(await authWeb.signInWithEmailAndPassword(this._delegate, email, password), { isNewUser: false });
  }

  async createUserWithEmailAndPassword(email: string, password: string): Promise<UserCredential> {
    return credential(await authWeb.createUserWithEmailAndPassword(this._delegate, email, password), { isNewUser: true });
  }

  async signInWithCustomToken(token: string): Promise<UserCredential> {
    return credential(await authWeb.signInWithCustomToken(this._delegate, token));
  }

  async signInWithCredential(cred: AuthCredential): Promise<UserCredential> {
    return credential(await authWeb.signInWithCredential(this._delegate, cred));
  }

  /** The v6 name of signInWithCredential. */
  signInAndRetrieveDataWithCredential(cred: AuthCredential): Promise<UserCredential> {
    return this.signInWithCredential(cred);
  }

  async signInWithPopup(provider: AuthProvider): Promise<UserCredential> {
    const fn = (authWeb.signInWithPopup as (a: authWeb.Auth, p: unknown) => Promise<authWeb.UserCredential>);
    return credential(await fn(this._delegate, provider));
  }

  async signInWithRedirect(provider: AuthProvider): Promise<void> {
    await callOptional("signInWithRedirect", this._delegate, provider);
  }

  /**
   * The result of a redirect sign-in. Without redirect support in `@cinderdb/auth/web` no redirect can be pending,
   * so this resolves with no user, as Firebase does on a page load that did not come back from a redirect.
   */
  async getRedirectResult(): Promise<UserCredential> {
    const fn = optional("getRedirectResult");
    if (!fn) return credential(null);
    return credential((await fn(this._delegate)) as authWeb.UserCredential | null);
  }

  async signInAnonymously(): Promise<UserCredential> {
    return credential(await callOptional<authWeb.UserCredential>("signInAnonymously", this._delegate));
  }

  async signInWithPhoneNumber(phoneNumber: string, applicationVerifier: unknown): Promise<ConfirmationResult> {
    return wrapConfirmation(await authWeb.signInWithPhoneNumber(this._delegate, phoneNumber, modularVerifier(applicationVerifier)));
  }

  fetchSignInMethodsForEmail(email: string): Promise<string[]> {
    return callOptional<string[]>("fetchSignInMethodsForEmail", this._delegate, email);
  }

  checkActionCode(code: string): Promise<ActionCodeInfo> {
    return callOptional<ActionCodeInfo>("checkActionCode", this._delegate, code);
  }

  sendSignInLinkToEmail(email: string, actionCodeSettings: ActionCodeSettings): Promise<void> {
    return authWeb.sendSignInLinkToEmail(this._delegate, email, actionCodeSettings);
  }

  isSignInWithEmailLink(emailLink: string): boolean {
    return authWeb.isSignInWithEmailLink(this._delegate, emailLink);
  }

  async signInWithEmailLink(email: string, emailLink?: string): Promise<UserCredential> {
    return credential(await authWeb.signInWithEmailLink(this._delegate, email, emailLink));
  }

  sendPasswordResetEmail(email: string, actionCodeSettings?: ActionCodeSettings | null): Promise<void> {
    return authWeb.sendPasswordResetEmail(this._delegate, email, actionCodeSettings);
  }

  verifyPasswordResetCode(code: string): Promise<string> {
    return authWeb.verifyPasswordResetCode(this._delegate, code);
  }

  confirmPasswordReset(code: string, newPassword: string): Promise<void> {
    return authWeb.confirmPasswordReset(this._delegate, code, newPassword);
  }

  applyActionCode(code: string): Promise<void> {
    return authWeb.applyActionCode(this._delegate, code);
  }

  /** `firebase.auth.Auth.Persistence.LOCAL` ("local"), `SESSION` ("session") or `NONE` ("none"). */
  async setPersistence(persistence: Persistence): Promise<void> {
    const p =
      persistence === "local"
        ? authWeb.browserLocalPersistence
        : persistence === "session"
          ? authWeb.browserSessionPersistence
          : persistence === "none"
            ? authWeb.inMemoryPersistence
            : null;
    if (!p) throw new authWeb.AuthError("auth/invalid-persistence-type", "Firebase: The specified persistence type is invalid. It can only be local, session or none. (auth/invalid-persistence-type).");
    await this._delegate.setPersistence(p);
  }

  signOut(): Promise<void> {
    return this._delegate.signOut();
  }

  useDeviceLanguage(): void {
    this._delegate.useDeviceLanguage();
  }

  /** As `connectAuthEmulator` of `@cinderdb/auth/web`: points this Auth at a local Cinder auth server (its origin). */
  useEmulator(url: string, options?: { disableWarnings?: boolean }): void {
    authWeb.connectAuthEmulator(this._delegate, url, options);
  }
}

// ---------------------------------------------------------------------------
// Phone sign-in classes with the v8 constructors
// ---------------------------------------------------------------------------

/** `new firebase.auth.RecaptchaVerifier(container, parameters?, app?)`: the v8 argument order (app last, default app). */
export class RecaptchaVerifier {
  /** @internal */ readonly _delegate: authWeb.RecaptchaVerifier;
  constructor(container: string | HTMLElement, parameters?: ConstructorParameters<typeof authWeb.RecaptchaVerifier>[2] | null, app?: FirebaseApp) {
    this._delegate = new authWeb.RecaptchaVerifier(authWeb.getAuth(_modularApp(app ?? firebase.app())), container, parameters ?? {});
  }
  get type(): string {
    return this._delegate.type;
  }
  render(): Promise<number> {
    return this._delegate.render();
  }
  verify(): Promise<string> {
    return this._delegate.verify();
  }
  clear(): void {
    this._delegate.clear();
  }
}

/** `new firebase.auth.PhoneAuthProvider(auth?)`: takes the compat Auth (default app's when omitted). */
export class PhoneAuthProvider {
  static readonly PROVIDER_ID = authWeb.PhoneAuthProvider.PROVIDER_ID;
  static readonly PHONE_SIGN_IN_METHOD = authWeb.PhoneAuthProvider.PHONE_SIGN_IN_METHOD;
  static credential(verificationId: string, verificationCode: string): authWeb.PhoneAuthCredential {
    return authWeb.PhoneAuthProvider.credential(verificationId, verificationCode);
  }
  readonly providerId = authWeb.PhoneAuthProvider.PROVIDER_ID;
  /** @internal */ readonly _delegate: authWeb.PhoneAuthProvider;
  constructor(auth?: Auth) {
    this._delegate = new authWeb.PhoneAuthProvider((auth ?? firebase.auth())._delegate);
  }
  verifyPhoneNumber(phoneInfoOptions: Parameters<authWeb.PhoneAuthProvider["verifyPhoneNumber"]>[0], applicationVerifier: unknown): Promise<string> {
    return this._delegate.verifyPhoneNumber(phoneInfoOptions, modularVerifier(applicationVerifier));
  }
}

// ---------------------------------------------------------------------------
// Registration on the firebase namespace
// ---------------------------------------------------------------------------

/**
 * Provider classes: the modular ones, which v8 code uses the same way (`new firebase.auth.GoogleAuthProvider()`).
 * PhoneAuthProvider and RecaptchaVerifier have other constructors in v8, so they are the compat classes above.
 */
const PROVIDERS = [
  "GoogleAuthProvider",
  "EmailAuthProvider",
  "GithubAuthProvider",
  "FacebookAuthProvider",
  "TwitterAuthProvider",
  "OAuthProvider",
  "SAMLAuthProvider",
  "TotpMultiFactorGenerator",
  "PhoneMultiFactorGenerator",
] as const;

const statics: Record<string, unknown> = { Auth, PhoneAuthProvider, RecaptchaVerifier };
for (const name of PROVIDERS) {
  const v = (authWeb as Record<string, unknown>)[name];
  if (v !== undefined) statics[name] = v;
}

_registerCompatService<Auth>({
  name: "auth",
  create: (app) => new Auth(app, authWeb.getAuth(_modularApp(app))),
  statics,
});

type AuthModule = typeof import("./auth");

declare module "./app" {
  interface FirebaseApp {
    /** The app's Auth (`@cinderdb/compat/auth` must be imported). */
    auth(): Auth;
  }
  namespace firebase {
    /** `firebase.User`. */
    type User = import("./auth").User;
    /** `firebase.auth(app?)`: the Auth of the app (default app when omitted). */
    function auth(app?: FirebaseApp): auth.Auth;
    namespace auth {
      type Auth = import("./auth").Auth;
      type UserCredential = import("./auth").UserCredential;
      type AdditionalUserInfo = import("./auth").AdditionalUserInfo;
      type AuthCredential = authWeb.AuthCredential;
      type AuthProvider = import("./auth").AuthProvider;
      type ActionCodeSettings = authWeb.ActionCodeSettings;
      type ActionCodeInfo = import("./auth").ActionCodeInfo;
      type IdTokenResult = authWeb.IdTokenResult;
      type UserInfo = authWeb.UserInfo;
      type Error = authWeb.AuthError;
      type GoogleAuthProvider = authWeb.GoogleAuthProvider;
      type EmailAuthProvider = authWeb.EmailAuthProvider;
      type PhoneAuthProvider = import("./auth").PhoneAuthProvider;
      type RecaptchaVerifier = import("./auth").RecaptchaVerifier;
      type ConfirmationResult = import("./auth").ConfirmationResult;
      type ApplicationVerifier = authWeb.ApplicationVerifier;
      const Auth: AuthModule["Auth"];
      const PhoneAuthProvider: AuthModule["PhoneAuthProvider"];
      const RecaptchaVerifier: AuthModule["RecaptchaVerifier"];
      const GoogleAuthProvider: typeof authWeb.GoogleAuthProvider;
      const EmailAuthProvider: typeof authWeb.EmailAuthProvider;
    }
  }
}

export { firebase };
export default firebase;

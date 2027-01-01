// `firebase-admin/auth`, switched. With CINDER_AUTH_MODE=cinder, getAuth() returns the registered Auth
// replacement (control.setAuthProvider, or the module named by CINDER_AUTH_MODULE, default @cinderdb/auth/admin);
// otherwise real Firebase Auth.
// The error and record classes stay the real ones.

import { realAuth } from "./real/auth";
import { authFor } from "./lib/entry";

const R = realAuth();

export const __cinderSwitch = true;

export const getAuth: typeof R.getAuth = ((app?: any) => authFor(app)) as any;

export const Auth = R.Auth;
export const BaseAuth = (R as any).BaseAuth;
export const Tenant = (R as any).Tenant;
export const TenantAwareAuth = (R as any).TenantAwareAuth;
export const TenantManager = (R as any).TenantManager;
export const ProjectConfig = (R as any).ProjectConfig;
export const ProjectConfigManager = (R as any).ProjectConfigManager;
export const MultiFactorInfo = (R as any).MultiFactorInfo;
export const MultiFactorSettings = (R as any).MultiFactorSettings;
export const PhoneMultiFactorInfo = (R as any).PhoneMultiFactorInfo;
export const UserInfo = R.UserInfo;
export const UserMetadata = R.UserMetadata;
export const UserRecord = R.UserRecord;
export const FirebaseAuthError = (R as any).FirebaseAuthError;
export const AuthClientErrorCode = (R as any).AuthClientErrorCode;

export type * from "./real/auth";

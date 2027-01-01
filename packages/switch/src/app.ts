// `firebase-admin/app`, switched. Apps are the real firebase-admin apps; the switch only makes sure
// that app.firestore() / app.auth() on them go through the switch when a mode is active.

import { realApp } from "./real/app";
import type * as T from "./real/app";
import { liveAppsArray, patchApp } from "./lib/entry";

const R = realApp();

export const __cinderSwitch = true;

export const initializeApp: typeof R.initializeApp = ((options?: any, name?: string) => patchApp(R.initializeApp(options, name))) as any;
export const getApp: typeof R.getApp = ((name?: string) => patchApp(R.getApp(name))) as any;
export const getApps: typeof R.getApps = (() => liveAppsArray(() => R.getApps()).slice()) as any;
export const deleteApp = R.deleteApp;
export const applicationDefault = R.applicationDefault;
export const cert = R.cert;
export const refreshToken = R.refreshToken;
export const FirebaseAppError = (R as any).FirebaseAppError;
export const AppErrorCodes = (R as any).AppErrorCodes;
export const SDK_VERSION = R.SDK_VERSION;

export type * from "./real/app";
export type App = T.App;

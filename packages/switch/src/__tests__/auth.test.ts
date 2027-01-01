// CINDER_AUTH_MODE=cinder routes admin.auth(), app.auth() and getAuth() to the registered Auth provider
// (control.setAuthProvider, or the module named by CINDER_AUTH_MODULE); anything else keeps real Firebase Auth.
// Routing only: the Auth replacement itself is tested in its own package.

import { afterAll, expect, test } from "bun:test";
import { useEmulatorEnv } from "./helpers";

useEmulatorEnv();

import admin from "../index";
import * as swAuth from "../auth";
import * as swApp from "../app";
import * as control from "../control";

/** A stand-in Auth replacement: one instance per app name, like a real implementation. */
class FakeAuth {
  constructor(readonly appName: string) {}
}
const instances = new Map<string, FakeAuth>();
const fake = {
  getAuth(app?: any) {
    const name = app?.name ?? "[DEFAULT]";
    let a = instances.get(name);
    if (!a) instances.set(name, (a = new FakeAuth(name)));
    return a;
  },
};

const realAuth: any = require("firebase-admin/auth");
const realApp: any = require("firebase-admin/app");
const saved = process.env.CINDER_AUTH_MODE;

afterAll(async () => {
  if (saved === undefined) delete process.env.CINDER_AUTH_MODE;
  else process.env.CINDER_AUTH_MODE = saved;
  control.setAuthProvider(null);
  await Promise.allSettled(realApp.getApps().filter((a: any) => a.name.startsWith("auth-test")).map((a: any) => a.delete()));
});

test("default: real Firebase Auth", () => {
  delete process.env.CINDER_AUTH_MODE;
  const app = admin.initializeApp({ projectId: "demo-switch" }, "auth-test-default");
  expect(admin.auth(app)).toBe(realAuth.getAuth(app));
  expect(swAuth.getAuth(app)).toBe(realAuth.getAuth(app));
  expect((app as any).auth()).toBe(realAuth.getAuth(app));
  expect(swAuth.UserRecord).toBe(realAuth.UserRecord);
});

test("CINDER_AUTH_MODE=cinder: the registered provider everywhere", () => {
  process.env.CINDER_AUTH_MODE = "cinder";
  control.setAuthProvider(fake);
  const app = admin.initializeApp({ projectId: "demo-switch" }, "auth-test-store");
  const a: any = admin.auth(app);
  expect(a).toBeInstanceOf(FakeAuth);
  expect(a).toBe(fake.getAuth(app));
  expect((app as any).auth()).toBe(a);
  expect(swAuth.getAuth(app)).toBe(a);
  expect((swApp.getApp("auth-test-store") as any).auth()).toBe(a);
  expect(admin.app("auth-test-store").auth()).toBe(a);
  expect(admin.auth() as unknown).toBe(fake.getAuth());
  // the error and record classes stay the real ones
  expect(swAuth.FirebaseAuthError).toBe(realAuth.FirebaseAuthError);
});

test("an unknown CINDER_AUTH_MODE keeps Firebase Auth", () => {
  process.env.CINDER_AUTH_MODE = "something-else";
  const app = admin.app("auth-test-default");
  expect(swAuth.getAuth(app)).toBe(realAuth.getAuth(app));
});

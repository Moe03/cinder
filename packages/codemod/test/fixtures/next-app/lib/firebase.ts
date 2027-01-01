// Client-side Firebase setup, as in a typical Next.js app.
import { initializeApp, getApps, getApp } from "firebase/app";
import { getFirestore, connectFirestoreEmulator, setLogLevel } from "firebase/firestore";
import { getAuth } from "firebase/auth";
import { getStorage } from "firebase/storage";
import { getAnalytics, isSupported } from "firebase/analytics";

const firebaseConfig = {
  apiKey: "demo-api-key",
  authDomain: "demo-cinder-wp7.firebaseapp.com",
  projectId: "demo-cinder-wp7",
  storageBucket: "demo-cinder-wp7.appspot.com",
  appId: "1:000000000000:web:0000000000000000",
};

export const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
export const db = getFirestore(app);
export const auth = getAuth(app);
export const storage = getStorage(app);

if (process.env.NODE_ENV === "development") {
  setLogLevel("debug");
  connectFirestoreEmulator(db, "127.0.0.1", 8080);
}

export async function startAnalytics(): Promise<void> {
  if (await isSupported()) getAnalytics(app);
}

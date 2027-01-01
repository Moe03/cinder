import { initializeApp } from "firebase/app";
import { getFirestore } from "firebase/firestore";
import { getAuth } from "firebase/auth";
import { getStorage } from "firebase/storage";

export const app = initializeApp({
  apiKey: "demo-key",
  authDomain: "demo-cinder-wp7.firebaseapp.com",
  projectId: "demo-cinder-wp7",
  storageBucket: "demo-cinder-wp7.appspot.com",
});
export const db = getFirestore(app);
export const auth = getAuth(app);
export const storage = getStorage(app);

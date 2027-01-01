import {
  addDoc,
  collection,
  doc,
  getDoc,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  where,
  type DocumentData,
  type Unsubscribe,
} from "firebase/firestore";
import { signInWithEmailAndPassword, onAuthStateChanged, type User } from "firebase/auth";
import { ref, uploadBytes, getDownloadURL } from "firebase/storage";
import { auth, db, storage } from "./firebase";

export interface Order extends DocumentData {
  id: string;
  total: number;
  status: string;
}

export function watchOpenOrders(uid: string, cb: (orders: Order[]) => void): Unsubscribe {
  const q = query(collection(db, "users", uid, "orders"), where("status", "==", "open"), orderBy("createdAt", "desc"), limit(20));
  return onSnapshot(q, (snap) => cb(snap.docs.map((d) => ({ id: d.id, ...(d.data() as { total: number; status: string }) }))));
}

export async function placeOrder(uid: string, total: number): Promise<string> {
  const r = await addDoc(collection(db, "users", uid, "orders"), { total, status: "open", createdAt: serverTimestamp() });
  await runTransaction(db, async (tx) => {
    const counter = doc(db, "stats", "orders");
    const snap = await tx.get(counter);
    tx.set(counter, { count: ((snap.data()?.count as number | undefined) ?? 0) + 1 });
  });
  return r.id;
}

export async function orderTotal(uid: string, id: string): Promise<number | null> {
  const snap = await getDoc(doc(db, "users", uid, "orders", id));
  return snap.exists() ? (snap.get("total") as number) : null;
}

export async function signIn(email: string, password: string): Promise<User> {
  return (await signInWithEmailAndPassword(auth, email, password)).user;
}

export function onUser(cb: (u: User | null) => void): () => void {
  return onAuthStateChanged(auth, cb);
}

export async function uploadReceipt(uid: string, bytes: Uint8Array): Promise<string> {
  const r = ref(storage, `receipts/${uid}/${Date.now()}.pdf`);
  await uploadBytes(r, bytes, { contentType: "application/pdf" });
  return getDownloadURL(r);
}

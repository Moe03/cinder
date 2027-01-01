import { addDoc, collection, getDocs, orderBy, query, serverTimestamp, where } from "firebase/firestore";
import { signInWithEmailAndPassword } from "firebase/auth";
import { getDownloadURL, ref, uploadBytes } from "firebase/storage";
import { getMessaging } from "firebase/messaging";
import { auth, db, storage } from "./firebase";

export async function signIn(email: string, password: string) {
  return signInWithEmailAndPassword(auth, email, password);
}

export async function openOrders(uid: string) {
  const q = query(collection(db, "users", uid, "orders"), where("status", "==", "open"), orderBy("createdAt", "desc"));
  return (await getDocs(q)).docs.map((d) => d.data());
}

export async function placeOrder(uid: string, total: number, receipt: Uint8Array) {
  const file = ref(storage, `receipts/${uid}/${Date.now()}.pdf`);
  await uploadBytes(file, receipt);
  return addDoc(collection(db, "users", uid, "orders"), { total, status: "open", createdAt: serverTimestamp(), receipt: await getDownloadURL(file) });
}

export const messaging = () => getMessaging();

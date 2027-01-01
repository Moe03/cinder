import { initializeApp } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";

initializeApp();

export async function closeOrder(uid: string, orderId: string) {
  await getFirestore().doc(`users/${uid}/orders/${orderId}`).update({ status: "closed", closedAt: FieldValue.serverTimestamp() });
}

export async function disableUser(uid: string) {
  await getAuth().updateUser(uid, { disabled: true });
}

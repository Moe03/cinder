// Route handler on the server: firebase-admin.
import { initializeApp, getApps } from "firebase-admin/app";
import { getFirestore, FieldValue, Timestamp } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { getMessaging } from "firebase-admin/messaging";

if (!getApps().length) initializeApp({ projectId: "demo-cinder-wp7" });

export async function POST(req: Request): Promise<Response> {
  const token = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  const { uid } = await getAuth().verifyIdToken(token);
  const body = (await req.json()) as { total: number };
  const ref = await getFirestore()
    .collection("users")
    .doc(uid)
    .collection("orders")
    .add({ total: body.total, status: "open", createdAt: FieldValue.serverTimestamp(), due: Timestamp.fromMillis(Date.now() + 86_400_000) });
  await getMessaging().send({ topic: `user-${uid}`, notification: { title: "Order placed" } });
  return Response.json({ id: ref.id });
}

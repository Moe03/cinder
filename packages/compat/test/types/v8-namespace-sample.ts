// Type test (compiled, never run): v8 code that names types through the firebase namespace.
import firebase from "../../src/index";

export const app: firebase.app.App = firebase.initializeApp({ projectId: "demo-types" }, "types");
export const db: firebase.firestore.Firestore = app.firestore();
export const auth: firebase.auth.Auth = app.auth();
export const storage: firebase.storage.Storage = app.storage();

export async function sample(user: firebase.User | null): Promise<string | null> {
  const ref: firebase.firestore.DocumentReference<firebase.firestore.DocumentData> = db.collection("profiles").doc(user?.uid ?? "anon");
  const snap: firebase.firestore.DocumentSnapshot = await ref.get();
  const q: firebase.firestore.Query = db.collection("profiles").where("age", ">=", 18);
  const qs: firebase.firestore.QuerySnapshot = await q.get();
  qs.forEach((d: firebase.firestore.QueryDocumentSnapshot) => void d.id);
  const ts: firebase.firestore.Timestamp = firebase.firestore.Timestamp.fromMillis(0);
  const fv: firebase.firestore.FieldValue = firebase.firestore.FieldValue.arrayUnion("x");
  const cred: firebase.auth.UserCredential = await auth.signInWithEmailAndPassword("a@example.com", "secret-password");
  const provider = new firebase.auth.GoogleAuthProvider();
  provider.addScope("email");
  await auth.setPersistence(firebase.auth.Auth.Persistence.LOCAL);
  const fileRef: firebase.storage.Reference = storage.ref("a").child("b.txt");
  const task: firebase.storage.UploadTask = fileRef.putString("hi", firebase.storage.StringFormat.RAW);
  const done: firebase.storage.UploadTaskSnapshot = await task;
  void [snap.exists, ts, fv, cred.user?.email, done.state === firebase.storage.TaskState.SUCCESS];
  return fileRef.getDownloadURL();
}

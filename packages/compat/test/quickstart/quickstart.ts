// A port of the Firebase v8 web quickstarts (FriendlyEats for Firestore, the email/password auth quickstart and
// the storage upload quickstart), written in plain namespaced v8 style.
//
// The parity test runs this file twice: as is, against the real `firebase/compat` SDK on the Firebase emulators,
// and with only the four import lines below rewritten to `@cinderdb/compat/...`, against a local cinder stack.
// Every step appends what the app would observe to `log`; the two logs must be identical.
//
// Synthetic data only.
import firebase from "firebase/compat/app";
import "firebase/compat/auth";
import "firebase/compat/firestore";
import "firebase/compat/storage";

export interface QuickstartOptions {
  /** Firebase app config. */
  config: Record<string, unknown>;
  /** App name, unique per run. */
  appName: string;
  /** Prefix for every collection and storage path, unique per run. */
  run: string;
  /** Where the local servers listen: the Firebase emulators, or on cinder the stack's own servers (useEmulator() points there). */
  emulators: { firestore: [string, number]; auth: string; storage: [string, number] };
}

type Entry = [string, ...unknown[]];

const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));

/** Waits until `cond()` holds (listeners deliver asynchronously). */
async function until(cond: () => boolean, label: string, ms = 8000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`quickstart: timed out waiting for ${label}`);
    await tick(10);
  }
}

async function codeOf(p: Promise<unknown> | (() => unknown)): Promise<string> {
  try {
    await (typeof p === "function" ? p() : p);
    return "ok";
  } catch (e: any) {
    return e?.code ?? String(e);
  }
}

/** Makes values comparable across backends: timestamps, references and blobs become tagged plain values. */
function plain(v: any): any {
  if (v instanceof firebase.firestore.Timestamp) return { ts: true };
  if (v instanceof firebase.firestore.GeoPoint) return { geo: [v.latitude, v.longitude] };
  // Document ids of users differ between backends; the collection path and the id length do not.
  if (v instanceof firebase.firestore.DocumentReference) return { ref: `${v.parent.path}/${"*".repeat(v.id.length)}` };
  if (v instanceof firebase.firestore.Blob) return { blob: v.toBase64() };
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) out[k] = plain(v[k]);
    return out;
  }
  return v;
}

const RESTAURANTS = [
  { name: "Bella Napoli", category: "Pizza", city: "Austin", price: 1, tags: ["family", "wood-fired"] },
  { name: "Golden Wok", category: "Chinese", city: "Denver", price: 2, tags: ["noodles"] },
  { name: "Le Petit Bistro", category: "French", city: "Austin", price: 3, tags: ["wine", "romantic"] },
  { name: "Slice Club", category: "Pizza", city: "Denver", price: 2, tags: ["late-night"] },
  { name: "Taco Loco", category: "Mexican", city: "Austin", price: 1, tags: ["family", "outdoor"] },
  { name: "Sushi Zen", category: "Japanese", city: "Seattle", price: 4, tags: ["omakase"] },
];

export async function runQuickstart(opts: QuickstartOptions): Promise<Entry[]> {
  const log: Entry[] = [];
  const app = firebase.initializeApp(opts.config, opts.appName);
  const auth = app.auth();
  const db = app.firestore();
  const storage = app.storage();
  auth.useEmulator(opts.emulators.auth);
  db.useEmulator(...opts.emulators.firestore);
  storage.useEmulator(...opts.emulators.storage);

  log.push(["app", app.name, firebase.app(opts.appName) === app, firebase.apps.includes(app)]);

  // ------------------------------------------------------------------ auth quickstart
  const states: Array<string | null> = [];
  const unsubAuth = auth.onAuthStateChanged((user) => states.push(user ? user.email : null));
  await until(() => states.length >= 1, "first auth state");
  log.push(["auth.initial", states[0], auth.currentUser]);

  const email = `${opts.run.toLowerCase()}@example.com`;
  const password = "correct-horse-battery-staple";
  log.push(["auth.weak", await codeOf(auth.createUserWithEmailAndPassword(`weak-${email}`, "123"))]);
  log.push(["auth.badEmail", await codeOf(auth.createUserWithEmailAndPassword("not-an-email", password))]);
  const created = await auth.createUserWithEmailAndPassword(email, password);
  log.push(["auth.created", created.user!.email, created.user!.emailVerified, created.additionalUserInfo?.isNewUser, created.operationType]);
  await until(() => states.at(-1) === email, "signed-in state");
  log.push(["auth.duplicate", await codeOf(auth.createUserWithEmailAndPassword(email, password))]);
  await created.user!.updateProfile({ displayName: "Quick Starter" });
  log.push(["auth.profile", auth.currentUser!.displayName, auth.currentUser === created.user]);
  const tokenResult = await auth.currentUser!.getIdTokenResult();
  log.push(["auth.token", tokenResult.claims.email, tokenResult.signInProvider, typeof (await auth.currentUser!.getIdToken())]);

  await auth.signOut();
  await until(() => states.at(-1) === null, "signed-out state");
  log.push(["auth.signedOut", auth.currentUser]);
  const signedIn = await auth.signInWithEmailAndPassword(email, password);
  log.push(["auth.signedIn", signedIn.user!.uid === created.user!.uid, signedIn.additionalUserInfo?.isNewUser, signedIn.operationType]);
  await until(() => states.at(-1) === email, "signed-in again");
  log.push(["auth.persistence", await codeOf(auth.setPersistence(firebase.auth.Auth.Persistence.NONE)), await codeOf(auth.setPersistence("bogus" as any))]);
  log.push(["auth.states", states]);
  unsubAuth();

  // ------------------------------------------------------------------ FriendlyEats (Firestore)
  const restaurants = db.collection(`${opts.run}-restaurants`);

  // addRestaurant: add() with server timestamps and a reference to the owner.
  const owner = db.collection(`${opts.run}-users`).doc(signedIn.user!.uid);
  await owner.set({ name: "Quick Starter", joined: firebase.firestore.FieldValue.serverTimestamp() });
  const added: firebase.firestore.DocumentReference[] = [];
  for (const r of RESTAURANTS) {
    added.push(await restaurants.add({ ...r, numRatings: 0, avgRating: 0, owner, createdAt: firebase.firestore.FieldValue.serverTimestamp() }));
  }
  log.push(["fe.added", added.length, added.every((r) => r.id.length === 20 && r.parent.isEqual(restaurants))]);

  // getAllRestaurants: a live query ordered by rating.
  const live: Array<{ size: number; changes: string[] }> = [];
  const unsubLive = restaurants.orderBy("avgRating", "desc").orderBy("name").limit(50).onSnapshot((snap) => {
    live.push({ size: snap.size, changes: snap.docChanges().map((c) => `${c.type}:${c.doc.data().name}`) });
  });
  await until(() => live.length >= 1 && live[0]!.size === RESTAURANTS.length, "restaurant list");

  // getFilteredRestaurants
  const pizza = await restaurants.where("category", "==", "Pizza").orderBy("price").get();
  log.push(["fe.filter", pizza.docs.map((d) => d.data().name)]);
  const cheapAustin = await restaurants.where("city", "==", "Austin").where("price", "<=", 2).orderBy("price").orderBy("name").get();
  log.push(["fe.filter2", cheapAustin.docs.map((d) => d.get("name"))]);
  const tagged = await restaurants.where("tags", "array-contains", "family").orderBy("name").get();
  log.push(["fe.arrayContains", tagged.docs.map((d) => d.id === d.ref.id && d.data().name)]);
  const some = await restaurants.where("category", "in", ["French", "Japanese"]).orderBy("name").get();
  log.push(["fe.in", some.docs.map((d) => d.data().name)]);
  const notPizza = await restaurants.where("category", "not-in", ["Pizza", "Chinese"]).orderBy("category").get();
  log.push(["fe.notIn", notPizza.docs.map((d) => d.data().category)]);
  const anyTag = await restaurants.where("tags", "array-contains-any", ["omakase", "noodles"]).orderBy("name").get();
  log.push(["fe.arrayContainsAny", anyTag.docs.map((d) => d.data().name)]);
  const notOne = await restaurants.where("price", "!=", 1).orderBy("price").orderBy("name").get();
  log.push(["fe.notEqual", notOne.docs.map((d) => [d.data().price, d.data().name])]);
  const byId = await restaurants.where(firebase.firestore.FieldPath.documentId(), "==", added[2]!.id).get();
  log.push(["fe.documentId", byId.size, byId.docs[0]?.data().name]);

  // Pagination with cursors.
  const page1 = await restaurants.orderBy("name").limit(2).get();
  const page2 = await restaurants.orderBy("name").startAfter(page1.docs[page1.docs.length - 1]).limit(2).get();
  const last2 = await restaurants.orderBy("name").limitToLast(2).get();
  const between = await restaurants.orderBy("price").orderBy("name").startAt(2).endBefore(4).get();
  log.push(["fe.pages", page1.docs.map((d) => d.data().name), page2.docs.map((d) => d.data().name), last2.docs.map((d) => d.data().name), between.docs.map((d) => d.data().name)]);

  // getRestaurant: one document, its reference field and timestamps.
  const one = await restaurants.doc(added[0]!.id).get();
  const oneData = one.data()!;
  log.push(["fe.get", one.exists, one.id === added[0]!.id, oneData.owner instanceof firebase.firestore.DocumentReference, oneData.owner.isEqual(owner), plain(oneData)]);
  log.push(["fe.missing", (await restaurants.doc("no-such-restaurant").get()).exists, (await restaurants.doc("no-such-restaurant").get()).data()]);

  // addRating: a transaction that reads the restaurant, writes a rating and updates the average.
  const addRating = (restaurantId: string, rating: { rating: number; text: string; userName: string }) => {
    const docRef = restaurants.doc(restaurantId);
    const ratingRef = docRef.collection("ratings").doc();
    return db.runTransaction((transaction) =>
      transaction.get(docRef).then((doc) => {
        const data = doc.data()!;
        const newAverage = (data.numRatings * data.avgRating + rating.rating) / (data.numRatings + 1);
        transaction.update(docRef, { numRatings: data.numRatings + 1, avgRating: newAverage });
        return transaction.set(ratingRef, { ...rating, timestamp: firebase.firestore.FieldValue.serverTimestamp() });
      })
    );
  };
  await addRating(added[1]!.id, { rating: 4, text: "Great noodles", userName: opts.run });
  await addRating(added[1]!.id, { rating: 5, text: "Even better", userName: opts.run });
  await addRating(added[3]!.id, { rating: 3, text: "Fine slice", userName: opts.run });
  const rated = (await restaurants.doc(added[1]!.id).get()).data()!;
  log.push(["fe.rated", rated.numRatings, rated.avgRating]);
  const ratings = await restaurants.doc(added[1]!.id).collection("ratings").orderBy("rating", "desc").get();
  log.push(["fe.ratings", ratings.docs.map((d) => [d.data().rating, d.data().text, d.data().timestamp instanceof firebase.firestore.Timestamp])]);
  const allRatings = await db.collectionGroup("ratings").where("userName", "==", opts.run).get();
  log.push(["fe.collectionGroup", allRatings.size, allRatings.docs.every((d) => [added[1]!.id, added[3]!.id].includes(d.ref.parent.parent!.id))]);
  const txResult = await db.runTransaction(async (tx) => {
    const snap = await tx.get(restaurants.doc(added[4]!.id));
    tx.update(restaurants.doc(added[4]!.id), "price", firebase.firestore.FieldValue.increment(1));
    return snap.data()!.price;
  });
  log.push(["fe.txReturn", txResult, (await restaurants.doc(added[4]!.id).get()).data()!.price]);

  await until(() => live.at(-1)!.changes.join() !== live[0]!.changes.join() && live.at(-1)!.size === RESTAURANTS.length, "rating update in the live list");
  unsubLive();
  const final = await restaurants.orderBy("avgRating", "desc").orderBy("name").limit(50).get();
  log.push(["fe.ranking", final.docs.map((d) => d.data().name)]);
  log.push(["fe.liveFull", live.find((l) => l.size === RESTAURANTS.length)]);

  // A document listener while the document changes, then is deleted.
  const featured = restaurants.doc("featured");
  const seen: Array<[boolean, unknown]> = [];
  const unsubDoc = featured.onSnapshot((doc) => seen.push([doc.exists, doc.exists ? doc.data()!.title : null]));
  await until(() => seen.length >= 1, "featured initial");
  await featured.set({ title: "Pick of the week", restaurant: added[2] });
  await until(() => seen.at(-1)![1] === "Pick of the week", "featured set");
  await featured.update({ title: "Pick of the month" });
  await until(() => seen.at(-1)![1] === "Pick of the month", "featured update");
  await featured.delete();
  await until(() => seen.at(-1)![0] === false && seen.length > 2, "featured delete");
  unsubDoc();
  log.push(["fe.docListener", seen]);

  // Field transforms and value types.
  const menu = db.doc(`${opts.run}-menus/${added[0]!.id}`);
  await menu.set({
    items: ["margherita", "marinara"],
    visits: 0,
    secretSauce: true,
    openedAt: firebase.firestore.Timestamp.fromDate(new Date("2020-05-01T12:00:00Z")),
    location: new firebase.firestore.GeoPoint(30.2672, -97.7431),
    logo: firebase.firestore.Blob.fromBase64String("iVBORw0KGgo="),
    nested: { a: 1, b: { c: 2 } },
  });
  await menu.update({
    items: firebase.firestore.FieldValue.arrayUnion("quattro formaggi", "margherita"),
    visits: firebase.firestore.FieldValue.increment(3),
    secretSauce: firebase.firestore.FieldValue.delete(),
    "nested.b.c": 5,
    updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
  });
  await menu.update(new firebase.firestore.FieldPath("nested", "a"), 10, "items", firebase.firestore.FieldValue.arrayRemove("marinara"));
  await menu.set({ chef: "Luigi" }, { merge: true });
  await menu.set({ visits: 100, ignored: "x" }, { mergeFields: ["visits"] });
  const menuSnap = await menu.get();
  log.push(["fe.transforms", plain(menuSnap.data()), menuSnap.get("nested.b.c"), menuSnap.get(new firebase.firestore.FieldPath("nested", "a"))]);
  log.push(["fe.timestamp", menuSnap.data()!.openedAt.toMillis(), menuSnap.data()!.openedAt.toDate().toISOString()]);
  log.push(["fe.blob", menuSnap.data()!.logo.toUint8Array().length, menuSnap.data()!.logo.isEqual(firebase.firestore.Blob.fromBase64String("iVBORw0KGgo="))]);

  // Batched writes.
  const batch = db.batch();
  batch.set(restaurants.doc("batch-a"), { name: "Batch A", price: 1 });
  batch.set(restaurants.doc("batch-b"), { name: "Batch B", price: 2 });
  batch.update(restaurants.doc(added[5]!.id), { price: 5 });
  batch.delete(restaurants.doc(added[2]!.id));
  await batch.commit();
  const afterBatch = await restaurants.orderBy("name").get();
  log.push(["fe.batch", afterBatch.docs.map((d) => d.data().name), (await restaurants.doc(added[5]!.id).get()).data()!.price]);

  // Converters.
  class Restaurant {
    constructor(readonly name: string, readonly price: number) {}
    label() {
      return `${this.name} (${"$".repeat(this.price)})`;
    }
  }
  const converter = {
    toFirestore: (r: Restaurant) => ({ name: r.name, price: r.price }),
    fromFirestore: (snapshot: any, options: any) => {
      const d = snapshot.data(options);
      return new Restaurant(d.name, d.price);
    },
  };
  const typed = restaurants.withConverter(converter);
  await typed.doc("typed").set(new Restaurant("Typed Diner", 2));
  const typedSnap = await typed.doc("typed").get();
  const cheap = await typed.where("price", "==", 2).orderBy("name").get();
  log.push(["fe.converter", typedSnap.data() instanceof Restaurant, typedSnap.data()!.label(), cheap.docs.map((d) => d.data().label())]);

  // Error codes.
  log.push(["fe.updateMissing", await codeOf(restaurants.doc("nope").update({ a: 1 }))]);
  log.push(["fe.badQuery", await codeOf(() => restaurants.limitToLast(2).get()), await codeOf(() => restaurants.where("price", "in", []).get())]);
  log.push(["fe.badPath", await codeOf(() => db.collection(`${opts.run}-x/y`)), await codeOf(() => db.doc(`${opts.run}-x`))]);
  log.push(["fe.undefinedField", await codeOf(() => restaurants.doc("undef").set({ a: undefined }))]);

  // ------------------------------------------------------------------ storage quickstart
  const root = storage.ref();
  const fileRef = root.child(`${opts.run}/images/photo.png`);
  log.push(["st.refs", fileRef.name, fileRef.fullPath.replace(opts.run, "RUN"), fileRef.parent!.name, fileRef.root.fullPath, fileRef.bucket === storage.ref().bucket]);
  const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
  const task = fileRef.put(bytes, { contentType: "image/png", customMetadata: { owner: "quick-starter" } });
  const states2: string[] = [];
  task.on(
    firebase.storage.TaskEvent.STATE_CHANGED,
    (snap) => states2.push(snap.state),
    (err) => states2.push(`error:${err.code}`),
    () => states2.push("complete")
  );
  const done = await task;
  log.push(["st.put", done.state, done.totalBytes, done.bytesTransferred, done.ref.fullPath === fileRef.fullPath, done.metadata.contentType, done.metadata.size]);
  await until(() => states2.includes("complete"), "upload complete");
  log.push(["st.observer", states2.at(-2), states2.at(-1)]);
  const url = await done.ref.getDownloadURL();
  const fetched = new Uint8Array(await (await fetch(url)).arrayBuffer());
  log.push(["st.download", fetched.length, Array.from(fetched.slice(0, 4))]);
  const md = await fileRef.getMetadata();
  log.push(["st.metadata", md.name, md.contentType, md.size, md.customMetadata, md.fullPath.replace(opts.run, "RUN")]);
  const md2 = await fileRef.updateMetadata({ cacheControl: "public, max-age=60", customMetadata: { owner: "someone-else" } });
  log.push(["st.updateMetadata", md2.cacheControl, md2.customMetadata]);

  const textRef = storage.ref(`${opts.run}/notes/hello.txt`);
  const t1 = await textRef.putString("Hello, cinder!");
  const t2 = await storage.ref(`${opts.run}/notes/b64.txt`).putString("SGVsbG8=", firebase.storage.StringFormat.BASE64);
  const t3 = await storage.ref(`${opts.run}/notes/data.txt`).putString("data:text/plain;base64,SGk=", "data_url");
  log.push(["st.putString", t1.totalBytes, t2.totalBytes, t3.totalBytes, t3.metadata.contentType]);
  log.push(["st.badBase64", await codeOf(() => storage.ref(`${opts.run}/notes/bad.txt`).putString("%%%", "base64"))]);
  log.push(["st.text", await (await fetch(await textRef.getDownloadURL())).text()]);

  const listing = await storage.ref(opts.run).listAll();
  log.push(["st.listAll", listing.prefixes.map((p) => p.name), listing.items.map((i) => i.name)]);
  const notes = await storage.ref(`${opts.run}/notes`).list({ maxResults: 2 });
  log.push(["st.list", notes.items.map((i) => i.name), !!notes.nextPageToken]);
  const notes2 = await storage.ref(`${opts.run}/notes`).list({ maxResults: 2, pageToken: notes.nextPageToken! });
  log.push(["st.list2", notes2.items.map((i) => i.name)]);

  await textRef.delete();
  log.push(["st.deleted", await codeOf(textRef.getDownloadURL()), await codeOf(textRef.getMetadata()), await codeOf(textRef.delete())]);
  log.push(["st.root", await codeOf(() => root.put(bytes)), await codeOf(() => root.getDownloadURL()), await codeOf(() => root.delete())]);
  log.push(["st.fromURL", storage.refFromURL(`gs://${fileRef.bucket}/${opts.run}/images/photo.png`).fullPath === fileRef.fullPath]);

  // ------------------------------------------------------------------ the end
  await auth.signOut();
  await app.delete();
  log.push(["app.deleted", await codeOf(() => firebase.app(opts.appName))]);
  return log;
}

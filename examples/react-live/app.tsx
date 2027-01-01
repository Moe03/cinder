// The browser side: the same imports you would write with firebase/firestore and
// react-firebase-hooks/firestore, pointed at @cinderdb/web and @cinderdb/react.

import { useState } from "react";
import { createRoot } from "react-dom/client";
import { addDoc, collection, getFirestore, limit, orderBy, query, serverTimestamp } from "@cinderdb/web";
import { configureDocstoreWeb, setDocstoreAuthTokenProvider } from "@cinderdb/web";
import { useCollection } from "@cinderdb/react";

// The gateway of cinder (server.ts fills in GATEWAY_URL when it bundles this file).
configureDocstoreWeb({ url: process.env.GATEWAY_URL ?? "ws://localhost:7101/docstore/ws" });

// DEMO ONLY: a random guest id stands in for a signed-in user (see cinder.config.ts).
// With @cinderdb/auth you would return the user's ID token here instead.
let guestId = localStorage.getItem("guestbook-guest-id");
if (!guestId) {
  guestId = crypto.randomUUID().replaceAll("-", "");
  localStorage.setItem("guestbook-guest-id", guestId);
}
const myUid = `guest-${guestId}`;
setDocstoreAuthTokenProvider(() => guestId);

const db = getFirestore();
const recent = query(collection(db, "messages"), orderBy("createdAt", "desc"), limit(20));

function Guestbook() {
  // A live listener: re-renders on every change, from this tab or any other.
  const [snap, loading, error] = useCollection(recent, { snapshotListenOptions: { includeMetadataChanges: true } });
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  const [writeError, setWriteError] = useState<string | null>(null);

  async function send(e: React.FormEvent) {
    e.preventDefault();
    setWriteError(null);
    const message = { uid: myUid, name: name.trim() || "Someone", text: text.trim(), createdAt: serverTimestamp() };
    setText("");
    try {
      await addDoc(collection(db, "messages"), message);
    } catch (err) {
      setWriteError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <main>
      <h1>Guestbook</h1>
      <p className="sub">Open this page in two windows: messages appear in both as they are written.</p>
      <form onSubmit={send}>
        <input className="name" placeholder="Name" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} />
        <input className="text" placeholder="Say something" value={text} maxLength={280} onChange={(e) => setText(e.target.value)} />
        <button disabled={!text.trim()}>Send</button>
      </form>
      {writeError && <p className="error">Write refused: {writeError}</p>}
      {error && <p className="error">{error.message}</p>}
      {loading && <p className="sub">Loading...</p>}
      <ul>
        {snap?.docs.map((d) => {
          const m = d.data();
          const at = m.createdAt?.toDate?.() as Date | undefined;
          return (
            <li key={d.id} className={d.metadata.hasPendingWrites ? "pending" : undefined}>
              <div className="meta">
                {m.name} {at ? `at ${at.toLocaleTimeString()}` : "(sending)"}
              </div>
              {m.text}
            </li>
          );
        })}
      </ul>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<Guestbook />);

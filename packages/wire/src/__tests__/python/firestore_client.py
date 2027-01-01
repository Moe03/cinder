"""The official Python client (google-cloud-firestore) against a Firestore endpoint given by FIRESTORE_EMULATOR_HOST.

Does CRUD, a query, a transaction, an aggregation and a listener, and prints one JSON object with what it saw.
The same script runs against the emulator and against cinder; the caller compares the two outputs.
"""
import json
import os
import sys
import threading

from google.cloud import firestore
from google.cloud.firestore_v1.base_query import FieldFilter

prefix = sys.argv[1]
db = firestore.Client(project=os.environ.get("FS_PROJECT", "demo-wire"))
out = {}
col = db.collection(f"{prefix}_py")

ref = col.document("a")
ref.set({"n": 1, "s": "x", "tags": ["a"], "m": {"k": True}})
out["get"] = ref.get().to_dict()
ref.update({"n": firestore.Increment(4), "tags": firestore.ArrayUnion(["b"]), "m.k": firestore.DELETE_FIELD})
out["updated"] = ref.get().to_dict()
for i in range(5):
    col.document(f"q{i}").set({"n": i * 10, "even": i % 2 == 0})
out["query"] = [d.id for d in col.where(filter=FieldFilter("even", "==", True)).order_by("n", direction=firestore.Query.DESCENDING).limit(2).stream()]
out["count"] = col.count().get()[0][0].value


@firestore.transactional
def bump(tx, r):
    snap = r.get(transaction=tx)
    tx.update(r, {"n": snap.get("n") + 1})


bump(db.transaction(), ref)
out["after tx"] = ref.get().get("n")

events = []
first = threading.Event()
seen = threading.Event()


def on_snap(docs, changes, read_time):
    events.append(sorted(d.id for d in docs))
    first.set()
    if any(e == ["a", "q0", "q1", "q2", "q3", "q4", "z"] for e in events):
        seen.set()


watch = col.on_snapshot(on_snap)
first.wait(10)
col.document("z").set({"n": 99})
seen.wait(10)
watch.unsubscribe()
out["listen saw z"] = seen.is_set()
out["listen first"] = events[0] if events else None

ref.delete()
out["deleted"] = ref.get().exists
print(json.dumps(out, sort_keys=True))

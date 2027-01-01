// Realistic storage.rules files with request cases, diffed against the Storage emulator.

import type { StorageCase, StorageSuite } from "../oracle/storage-harness";
import type { StorageOp } from "../oracle/storage";
import type { OracleAuth, Verdict } from "../oracle/firestore";

type Auth = OracleAuth | null;
const user = (uid: string, claims?: Record<string, unknown>): OracleAuth => ({ uid, ...(claims ? { claims } : {}) });
const alice = user("alice");
const bob = user("bob");
const anon: Auth = null;
const MB = 1024 * 1024;

const c = (name: string, auth: Auth, op: StorageOp, expect?: Verdict, cinderDenies?: string): StorageCase => ({
  name,
  auth,
  op,
  ...(expect ? { expect } : {}),
  ...(cinderDenies ? { cinderDenies } : {}),
});
const up = (path: string, size: number, contentType?: string, metadata?: Record<string, string>): StorageOp => ({ kind: "upload", path, size, contentType, metadata });
const read = (path: string): StorageOp => ({ kind: "read", path });
const del = (path: string): StorageOp => ({ kind: "delete", path });
const ls = (folder: string): StorageOp => ({ kind: "list", folder });
const patch = (path: string, contentType?: string, metadata?: Record<string, string>): StorageOp => ({ kind: "update", path, contentType, metadata });

/** Profile pictures: anyone reads, owners write images under 5 MB. */
const avatars: StorageSuite = {
  name: "storage-avatars",
  rules: `rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /users/{userId}/avatar/{fileName} {
      allow read: if true;
      allow write: if request.auth != null && request.auth.uid == userId
        && request.resource.size < 5 * 1024 * 1024
        && request.resource.contentType.matches('image/.*');
      allow delete: if request.auth.uid == userId;
    }
  }
}`,
  seed: { "users/alice/avatar/me.png": { size: 10, contentType: "image/png" } },
  cases: [
    c("read an avatar", anon, read("users/alice/avatar/me.png"), "allow"),
    c("read a missing avatar", anon, read("users/alice/avatar/none.png"), "allow"),
    c("list avatars", anon, ls("users/alice/avatar"), "allow"),
    c("upload my png", alice, up("users/alice/avatar/new.png", 1000, "image/png"), "allow"),
    c("upload my jpeg", alice, up("users/alice/avatar/new.jpg", 1000, "image/jpeg"), "allow"),
    c("upload a pdf", alice, up("users/alice/avatar/doc.pdf", 1000, "application/pdf"), "deny"),
    c("upload without a type", alice, up("users/alice/avatar/x", 1000), "deny"),
    c("upload 6 MB", alice, up("users/alice/avatar/big.png", 6 * MB, "image/png"), "deny"),
    c("upload just under 5 MB", alice, up("users/alice/avatar/edge.png", 5 * MB - 1, "image/png"), "allow"),
    c("upload exactly 5 MB", alice, up("users/alice/avatar/edge.png", 5 * MB, "image/png"), "deny"),
    c("upload to bob's folder", alice, up("users/bob/avatar/x.png", 10, "image/png"), "deny"),
    c("upload signed out", anon, up("users/alice/avatar/x.png", 10, "image/png"), "deny"),
    c("overwrite my avatar", alice, up("users/alice/avatar/me.png", 20, "image/png"), "allow"),
    c("change my avatar's type to text", alice, patch("users/alice/avatar/me.png", "text/plain"), "deny"),
    c("change my avatar's type to webp", alice, patch("users/alice/avatar/me.png", "image/webp"), "allow"),
    c("delete my avatar", alice, del("users/alice/avatar/me.png"), "allow"),
    c("delete alice's avatar", bob, del("users/alice/avatar/me.png"), "deny"),
    c("delete a missing avatar", alice, del("users/alice/avatar/none.png"), "allow"),
    c("upload outside any match", alice, up("other/x.png", 10, "image/png"), "deny"),
  ],
};

/** Private user files: everything under users/{uid} for the owner only, lists included. */
const privateFiles: StorageSuite = {
  name: "storage-private-files",
  rules: `rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /private/{userId}/{allPaths=**} {
      allow read, write: if request.auth != null && request.auth.uid == userId;
    }
    match /{allPaths=**} {
      allow read, write: if false;
    }
  }
}`,
  seed: { "private/alice/a.txt": { contentType: "text/plain" }, "private/alice/docs/b.txt": { contentType: "text/plain" } },
  cases: [
    c("read my file", alice, read("private/alice/a.txt"), "allow"),
    c("read my nested file", alice, read("private/alice/docs/b.txt"), "allow"),
    c("read alice's file", bob, read("private/alice/a.txt"), "deny"),
    c("list my folder", alice, ls("private/alice"), "allow"),
    c("list my subfolder", alice, ls("private/alice/docs"), "allow"),
    c("list alice's folder", bob, ls("private/alice"), "deny"),
    c("list the private root", alice, ls("private"), "deny"),
    c("list the bucket root", alice, ls(""), "deny"),
    c("upload a deep file", alice, up("private/alice/x/y/z.bin", 100), "allow"),
    c("upload to bob", alice, up("private/bob/z.bin", 100), "deny"),
    c("delete my file", alice, del("private/alice/a.txt"), "allow"),
    c("signed out read", anon, read("private/alice/a.txt"), "deny"),
    c("public path", alice, read("public/x"), "deny"),
  ],
};

/** No overwrites, owner recorded in custom metadata on the seeded objects, admins via a claim. */
const sharedUploads: StorageSuite = {
  name: "storage-shared-uploads",
  rules: `rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    function isAdmin() { return request.auth.token.admin == true; }
    match /uploads/{fileId} {
      allow get: if request.auth != null;
      allow list: if isAdmin();
      allow create: if request.auth != null && resource == null && request.resource.size <= 1024 * 1024;
      allow update: if isAdmin();
      allow delete: if isAdmin() || resource.metadata.owner == request.auth.uid;
    }
    match /uploads/{fileId}/thumbs/{thumb} {
      allow read: if true;
      allow write: if false;
    }
  }
}`,
  seed: {
    "uploads/a": { contentType: "image/png", metadata: { owner: "alice" } },
    "uploads/b": { contentType: "image/png", metadata: { owner: "bob" } },
    "uploads/c": { contentType: "image/png" },
    "uploads/a/thumbs/s": { contentType: "image/png" },
  },
  cases: [
    c("signed in reads", bob, read("uploads/a"), "allow"),
    c("signed out reads", anon, read("uploads/a"), "deny"),
    c("user lists", bob, ls("uploads"), "deny"),
    c("admin lists", user("root", { admin: true }), ls("uploads"), "allow"),
    c("new upload", bob, up("uploads/new", 100, "image/png"), "allow"),
    c("new upload, 1 MB", bob, up("uploads/new", MB, "image/png"), "allow"),
    c("new upload, over 1 MB", bob, up("uploads/new", MB + 1, "image/png"), "deny"),
    c("overwrite", bob, up("uploads/a", 100, "image/png"), "deny"),
    c("overwrite as admin (an upload is always a create)", user("root", { admin: true }), up("uploads/a", 100, "image/png"), "deny"),
    c("admin updates a missing object", user("root", { admin: true }), patch("uploads/none", "image/png"), "allow"),
    c("owner deletes", alice, del("uploads/a"), "allow"),
    c("other user deletes", bob, del("uploads/a"), "deny"),
    c("delete a file without an owner", alice, del("uploads/c"), "deny"),
    c("admin deletes", user("root", { admin: true }), del("uploads/c"), "allow"),
    c("admin updates metadata", user("root", { admin: true }), patch("uploads/a", "image/jpeg"), "allow"),
    c("user updates metadata", alice, patch("uploads/a", "image/jpeg"), "deny"),
    c("read a thumb", anon, read("uploads/a/thumbs/s"), "allow"),
    c("list thumbs", anon, ls("uploads/a/thumbs"), "allow"),
    c("write a thumb", user("root", { admin: true }), up("uploads/a/thumbs/t", 10, "image/png"), "deny"),
  ],
};

/** Media library: file names, extensions and types validated together; time-limited public share folder. */
const media: StorageSuite = {
  name: "storage-media-validation",
  rules: `rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    function validName(name) { return name.matches('[a-z0-9_-]{1,40}\\\\.(png|jpe?g|gif|mp4)'); }
    function typeFits(name) {
      let ext = name.split('\\\\.')[1];
      return (ext == 'mp4' && request.resource.contentType == 'video/mp4')
        || (ext != 'mp4' && request.resource.contentType.matches('image/(png|jpeg|gif)'));
    }
    match /media/{uid}/{name} {
      allow read: if request.auth.uid == uid;
      allow create: if request.auth.uid == uid && validName(name) && typeFits(name)
        && request.resource.size > 0
        && request.resource.size < (request.resource.contentType == 'video/mp4' ? 100 : 10) * 1024 * 1024;
    }
    match /share/{file} {
      allow read: if resource.timeCreated > request.time - duration.value(1, 'h');
      allow create: if request.auth != null && request.resource.size < 1024;
    }
  }
}`,
  seed: { "share/fresh": { size: 3 }, "media/alice/a.png": { contentType: "image/png" } },
  cases: [
    c("png", alice, up("media/alice/cat.png", 1000, "image/png"), "allow"),
    c("jpg as jpeg", alice, up("media/alice/cat.jpg", 1000, "image/jpeg"), "allow"),
    c("jpeg extension", alice, up("media/alice/cat.jpeg", 1000, "image/jpeg"), "allow"),
    c("png named gif", alice, up("media/alice/cat.gif", 1000, "image/png"), "allow"),
    c("mp4", alice, up("media/alice/clip.mp4", 50 * MB, "video/mp4"), "allow"),
    c("mp4 too big", alice, up("media/alice/clip.mp4", 120 * MB, "video/mp4"), "deny"),
    c("image 20 MB", alice, up("media/alice/big.png", 20 * MB, "image/png"), "deny"),
    c("mp4 named png", alice, up("media/alice/clip.png", 1000, "video/mp4"), "deny"),
    c("png named mp4", alice, up("media/alice/cat.mp4", 1000, "image/png"), "deny"),
    c("capital letters", alice, up("media/alice/Cat.png", 1000, "image/png"), "deny"),
    c("no extension", alice, up("media/alice/cat", 1000, "image/png"), "deny"),
    c("two dots", alice, up("media/alice/cat.png.exe", 1000, "image/png"), "deny"),
    c("empty file", alice, up("media/alice/empty.png", 0, "image/png"), "deny"),
    c("svg", alice, up("media/alice/x.svg", 100, "image/svg+xml"), "deny"),
    c("someone else's folder", bob, up("media/alice/cat.png", 1000, "image/png"), "deny"),
    c("read own media", alice, read("media/alice/a.png"), "allow"),
    c("read a fresh share", anon, read("share/fresh"), "allow"),
    c("read a missing share", anon, read("share/none"), "deny"),
    c("share a small file", bob, up("share/new", 100), "allow"),
    c("share a big file", bob, up("share/new", 2000), "deny"),
  ],
};

/** Custom metadata: stored metadata (resource.metadata) and the incoming one (request.resource.metadata). */
const metadataRules: StorageSuite = {
  name: "storage-metadata",
  rules: `rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /docs/{doc} {
      allow read: if resource.metadata.visibility == 'public' || resource.metadata.owner == request.auth.uid;
      allow create: if request.resource.metadata.owner == request.auth.uid;
      allow update: if resource.metadata.owner == request.auth.uid;
    }
    match /owned/{doc} {
      allow create: if request.resource.metadata.size() <= 2 && request.resource.metadata.get('owner', '') == request.auth.uid;
      allow update: if request.resource.metadata.owner == resource.metadata.owner
        && request.resource.metadata.get('locked', 'no') != 'yes';
    }
    match /tagged/{doc} {
      allow read: if resource.metadata.keys().hasAny(['tag']);
      allow create: if request.auth != null;
    }
  }
}`,
  seed: {
    "docs/pub": { metadata: { visibility: "public", owner: "alice" } },
    "docs/priv": { metadata: { visibility: "private", owner: "alice" } },
    "tagged/yes": { metadata: { tag: "x" } },
    "tagged/no": {},
    "owned/a": { metadata: { owner: "alice" } },
  },
  cases: [
    c("public doc", anon, read("docs/pub"), "allow"),
    c("private doc, owner", alice, read("docs/priv"), "allow"),
    c("private doc, other", bob, read("docs/priv"), "deny"),
    c("tagged", anon, read("tagged/yes"), "allow"),
    c("untagged", anon, read("tagged/no"), "deny"),
    c("upload with my owner metadata", alice, up("docs/new", 10, "text/plain", { owner: "alice" }), "allow"),
    c("upload with someone else's owner metadata", alice, up("docs/new", 10, "text/plain", { owner: "bob" }), "deny"),
    c("upload without metadata", alice, up("docs/new", 10, "text/plain"), "deny"),
    c("owner updates", alice, patch("docs/priv", "text/plain"), "allow"),
    c("other updates", bob, patch("docs/priv", "text/plain"), "deny"),
    c("upload tagged", alice, up("tagged/new", 1), "allow"),
    c("update with metadata keeps owner", alice, patch("docs/priv", undefined, { note: "x" }), "allow"),
    c("create owned, mine", alice, up("owned/b", 5, "text/plain", { owner: "alice" }), "allow"),
    c("create owned, three keys", alice, up("owned/b", 5, "text/plain", { owner: "alice", a: "1", b: "2" }), "deny"),
    c("create owned, no metadata", alice, up("owned/b", 5, "text/plain"), "deny"),
    c("update owned, add a note", alice, patch("owned/a", undefined, { note: "x" }), "allow"),
    c("update owned, change the owner", alice, patch("owned/a", undefined, { owner: "bob" }), "deny"),
    c("update owned, lock it", alice, patch("owned/a", undefined, { locked: "yes" }), "deny"),
    c("update owned, type only", alice, patch("owned/a", "text/plain"), "allow"),
  ],
};

/** A rules_version 1 storage file (the old default), wildcard paths and the bucket variable. */
const legacy: StorageSuite = {
  name: "storage-legacy-v1",
  rules: `service firebase.storage {
  match /b/{bucket}/o {
    match /{allPaths=**} {
      allow read: if request.auth != null;
    }
    match /public/{name} {
      allow read;
      allow write: if request.auth != null && bucket == 'demo-rules.appspot.com';
    }
  }
}`,
  seed: { "public/a": {}, "x/y": {} },
  cases: [
    c("signed in reads anything", alice, read("x/y"), "allow"),
    c("signed out reads anything", anon, read("x/y"), "deny"),
    c("signed out reads public", anon, read("public/a"), "allow"),
    c("signed out lists public (v1 files never allow lists)", anon, ls("public"), "deny"),
    c("signed in lists the root (v1)", alice, ls(""), "deny"),
    c("signed in writes public", alice, up("public/b", 10), "allow"),
    c("signed out writes public", anon, up("public/b", 10), "deny"),
    c("signed in writes elsewhere", alice, up("x/z", 10), "deny"),
  ],
};

export const storageSuites: StorageSuite[] = [avatars, privateFiles, sharedUploads, media, metadataRules, legacy];

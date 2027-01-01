// Example policy for a small blog: profiles, posts and private drafts.
//
//   users/{uid}                  each user reads and writes only their own profile; `apiKey` is write-only
//   posts/{postId}               anyone reads published posts; authors read, create, update and delete their own
//   posts/{postId}/comments/{c}  signed-in users comment on published posts; authors of a comment may delete it
//
// Wire it into the gateway:
//
//   import { createPolicy } from "@cinderdb/policy";
//   import { blogRules } from "./blog-policy";
//   const policy = createPolicy({ rules: blogRules, data: { getDoc: (p) => trustedReader(p) } });
//   startGateway({ pool, policy, authenticate });

import { someConstraintAllows, type Rule } from "../src/index";

const profiles: Rule = {
  name: "users",
  pattern: "users/{uid}",
  read: (r) => r.v.uid === r.params.uid,
  create: (r, after) => r.v.uid === r.params.uid && after.role === undefined,
  // `role` is set by your backend only; a browser write that changes it is denied.
  update: (r, _before, _after, w) => r.v.uid === r.params.uid && !w.changed.has("role"),
  writeOnly: () => ["apiKey"],
  secretFields: ["apiKey"],
};

const posts: Rule = {
  name: "posts",
  pattern: "posts/{postId}",
  read: (r, doc) => !!doc && (doc.published === true || doc.authorId === r.v.uid),
  // A query is allowed when it is limited to published posts, or to the caller's own posts.
  list: async (r) =>
    (await someConstraintAllows(r.spec, "published", (v) => v === true)) ||
    (await someConstraintAllows(r.spec, "authorId", (v) => !!r.v.uid && v === r.v.uid)),
  create: (r, after) => !!r.v.uid && after.authorId === r.v.uid,
  update: (r, before, after) => !!r.v.uid && before.authorId === r.v.uid && after.authorId === r.v.uid,
  delete: (r, before) => !!r.v.uid && before.authorId === r.v.uid,
};

const comments: Rule = {
  name: "comments",
  pattern: "posts/{postId}/comments/{commentId}",
  read: async (r) => (await r.L.get(`posts/${r.params.postId}`))?.published === true,
  list: async (r) => (await r.L.get(`posts/${r.params.postId}`))?.published === true,
  create: async (r, after) =>
    !!r.v.uid && after.authorId === r.v.uid && (await r.L.get(`posts/${r.params.postId}`))?.published === true,
  delete: (r, before) => !!r.v.uid && before.authorId === r.v.uid,
};

export const blogRules: Rule[] = [profiles, posts, comments];

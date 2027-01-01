// Who may read and write what, from the browser.
// cinder has no `firestore.rules` interpreter: rules are plain TypeScript functions.
// Anything no rule allows is denied.

import type { Rule } from "@cinderdb/policy";

const ALLOWED_FIELDS = new Set(["uid", "name", "text", "createdAt"]);

const messages: Rule = {
  name: "messages",
  pattern: "messages/{messageId}",
  // A public guestbook: anyone may read and list.
  read: () => true,
  list: () => true,
  // A signed-in caller may add a short message under their own uid, with only the expected fields.
  // There is no update or delete rule, so nobody can edit or remove messages from the browser.
  // (The policy engine also denies every browser write without a uid.)
  create: (r, after) =>
    after.uid === r.v.uid &&
    Object.keys(after).every((k) => ALLOWED_FIELDS.has(k)) &&
    typeof after.text === "string" &&
    after.text.trim().length > 0 &&
    after.text.length <= 280 &&
    typeof after.name === "string" &&
    after.name.length <= 40,
};

export const guestbookRules: Rule[] = [messages];

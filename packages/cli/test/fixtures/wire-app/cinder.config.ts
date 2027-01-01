// Config for the `cinder serve` wire test: `--roles all` with the wire role (CINDER_WIRE_PORT in the environment).
// Database, secrets, ports and storage folder come from the environment the test sets.
type Req = { v: { uid: string | null } };
type Note = { owner?: string };

const rules = [
  // Signed-in users read every note and write only notes they own.
  {
    name: "notes",
    pattern: "notes/{id}",
    read: (r: Req) => !!r.v.uid,
    list: (r: Req) => !!r.v.uid,
    create: (r: Req, after: Note) => !!r.v.uid && after.owner === r.v.uid,
    update: (r: Req, after: Note) => !!r.v.uid && after.owner === r.v.uid,
  },
];

export default {
  rules,
  // A named database: its listeners need its schema's own change feed in the wire role.
  databases: { "(default)": "public", reports: "docstore_reports" },
  auth: { options: { rateLimit: false, passwordSignUp: true } },
  storage: {
    authorize: ({ auth, path }: { auth: { uid: string } | null; path: string }) => !!auth && path.startsWith(`users/${auth.uid}/`),
  },
};

// Config of `docker compose -f deploy/compose.yml up`: the React guestbook's rules and demo sign-in
// (examples/react-live), with every role of the server on. Local development only.

import guestbook from "../examples/react-live/cinder.config";
import type { CinderConfig } from "@cinderdb/server";

const config: CinderConfig = {
  ...guestbook,
  storage: {
    // Each guest may store files under users/{uid}/.
    authorize: ({ auth, path }) => !!auth && path.startsWith(`users/${auth.uid}/`),
  },
};

export default config;

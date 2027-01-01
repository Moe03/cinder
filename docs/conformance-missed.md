# The suites the first runs missed, and what Cinder does not cover

`packages/conformance/missed` runs the official Firebase and Google Cloud suites the other runners leave out: the compat packages, the browser side of Functions and Storage, the Go and Python suites, the Auth and Storage emulator's own specs, and the suites' production modes.
No test file is edited.

```bash
bun packages/conformance/missed/run-missed.ts --list
bun packages/conformance/missed/run-missed.ts --suite go-firestore,storage-browser
bun packages/conformance/missed/run-missed.ts --suite all
bun packages/conformance/missed/inventory.ts
```

Every run has an empty home folder, a service account made on the spot, and a sandbox that allows loopback connections only.
In a suite's production mode a local TLS front answers for Google's host names, with a certificate authority made for the run.
The sandbox is macOS only.

Results are in `packages/conformance/results/missed`, one file per suite, each failure with its reason where it is known.
`skip-groups.json` there lists what the suites skip and what was done about each group.
`packages/conformance/results/inventory.json` classifies every test file of the eleven checkouts.

## Firebase products Cinder does not cover

Cinder replaces Authentication, Cloud Firestore (Standard edition), the Realtime Database, Cloud Storage, Cloud Functions and their security rules.
It is not a replacement for all of Firebase.
It has nothing for:

- Cloud Messaging, In-App Messaging and Installations
- Remote Config and A/B Testing
- App Check
- Analytics, Crashlytics and Performance Monitoring
- Hosting and App Hosting
- Data Connect
- Firebase AI Logic and Firebase ML
- Extensions
- App Distribution and Test Lab
- Dynamic Links (which Google has shut down)

Inside the products it does cover, it does not offer Firestore's Enterprise edition (pipelines, BSON types), Identity Platform's project config API, tenants, SAML, the Security Rules management API, or the bucket settings of Google Cloud Storage (IAM, lifecycle, versioning, retention, notifications, KMS and customer-supplied keys).

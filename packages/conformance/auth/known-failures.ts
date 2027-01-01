// Failures with a known reason: a deliberate Cinder difference, or something the suite needs that no local server
// provides. `match` is a substring of the test's full name. The runner copies the reason into results/auth.json.
export const KNOWN: { match: string; reason: string }[] = [
  {
    match: "to update profile",
    reason:
      "deliberate: Cinder only stores a photoURL that is an https URL on a public DNS name (update-user-validation.ts, a pen test fix); the suite sets 'photo-url' and 'http://photo.test/david.png', which Firebase stores as given",
  },
];

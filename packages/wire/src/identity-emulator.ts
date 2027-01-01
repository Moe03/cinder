// The Firebase Auth emulator's development surface, for the official SDK test suites and local development only.
//
// createAuthEmulatorStore() gives the email and SMS senders to configure on the cinder auth server (they keep the
// codes instead of sending anything) and, passed to createIdentityToolkitHandler as `emulator`, turns on:
//   DELETE /emulator/v1/projects/{p}/accounts           every account is deleted
//   GET    /emulator/v1/projects/{p}/oobCodes           the email action codes sent: { oobCodes: [...] }
//   GET    /emulator/v1/projects/{p}/verificationCodes  the SMS codes sent: { verificationCodes: [...] }
// and the emulator's token formats (unsigned ID tokens and session cookies, JSON custom tokens). Anyone can read
// every code and forge every token there: never turn it on where real users sign in.

import type { EmailSenders, PhoneAuthConfig } from "@cinderdb/auth";

export interface EmulatorOobCode {
  email: string;
  /** The address a VERIFY_AND_CHANGE_EMAIL code moves the account to. */
  newEmail?: string;
  requestType: "EMAIL_SIGNIN" | "PASSWORD_RESET" | "VERIFY_EMAIL" | "VERIFY_AND_CHANGE_EMAIL";
  oobCode: string;
  oobLink: string;
}

export interface EmulatorVerificationCode {
  phoneNumber: string;
  sessionInfo: string;
  code: string;
}

export interface AuthEmulatorStore {
  /** Email senders for createAuthServer({ email }): the links are kept, nothing is sent. */
  readonly email: Required<Pick<EmailSenders, "sendSignInLink" | "sendResetPassword" | "sendVerificationEmail" | "sendVerifyAndChangeEmail">>;
  /** For createAuthServer({ phone: { sendSms } }): the codes are kept, no SMS is sent. */
  readonly sendSms: PhoneAuthConfig["sendSms"];
  oobCodes(): EmulatorOobCode[];
  verificationCodes(): EmulatorVerificationCode[];
  /** Lists a code an admin generated (nothing is sent for it), as the emulator does. */
  generated(code: EmulatorOobCode): void;
  /** Forgets one used code (an email action code, or an SMS code by its sessionInfo), as the emulator does. */
  used(code: string): void;
  /** Forgets every code (the emulator does this when the accounts are cleared). */
  clear(): void;
}

/** At most this many codes of each kind are kept; the oldest go first. */
const MAX_KEPT = 10_000;

export function createAuthEmulatorStore(): AuthEmulatorStore {
  let oob: EmulatorOobCode[] = [];
  let sms: EmulatorVerificationCode[] = [];
  const add = (c: EmulatorOobCode) => {
    oob.push(c);
    if (oob.length > MAX_KEPT) oob = oob.slice(-MAX_KEPT);
  };
  const keep = (type: EmulatorOobCode["requestType"]) => (input: { email: string; newEmail?: string; url: string; token: string }) => {
    let code = input.token;
    try {
      code = new URL(input.url).searchParams.get("oobCode") || input.token;
    } catch {}
    add({ email: input.email, ...(input.newEmail ? { newEmail: input.newEmail } : {}), requestType: type, oobCode: code, oobLink: input.url });
  };
  return {
    email: {
      sendSignInLink: keep("EMAIL_SIGNIN"),
      sendResetPassword: keep("PASSWORD_RESET"),
      sendVerificationEmail: keep("VERIFY_EMAIL"),
      // Listed under the account's address, with the new one beside it, as the emulator lists it.
      sendVerifyAndChangeEmail: ({ email, currentEmail, url, token }) => keep("VERIFY_AND_CHANGE_EMAIL")({ email: currentEmail ?? email, newEmail: email, url, token }),
    },
    sendSms({ phoneNumber, code, verificationId }) {
      sms.push({ phoneNumber, sessionInfo: verificationId, code });
      if (sms.length > MAX_KEPT) sms = sms.slice(-MAX_KEPT);
    },
    oobCodes: () => oob.map((c) => ({ ...c })),
    verificationCodes: () => sms.map((c) => ({ ...c })),
    generated: add,
    used(code) {
      oob = oob.filter((c) => c.oobCode !== code);
      sms = sms.filter((c) => c.sessionInfo !== code);
    },
    clear() {
      oob = [];
      sms = [];
    },
  };
}

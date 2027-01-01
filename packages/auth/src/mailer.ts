/**
 * A pluggable mailer for the auth emails: give it one `send(message)` (SMTP, Resend, SES, Postmark...) and it
 * becomes the server's `email` senders, with plain default templates shaped like Firebase's:
 *
 *   createAuthServer({ email: mailerEmailSenders({ send: (m) => smtp.sendMail(m) }, { appName: "Acme" }) })
 *
 * Pass `templates` to replace any of them. The admin SDK's generate*Link calls return links without sending
 * anything, as in Firebase; send those with the same mailer if you like.
 */
import type { EmailSenders } from "./server.ts";

export type MailKind = "signIn" | "resetPassword" | "verifyEmail" | "verifyAndChangeEmail" | "otp";

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
  kind: MailKind;
}

export interface Mailer {
  send(message: MailMessage): void | Promise<void>;
}

export type MailTemplate = (input: { appName: string; email: string; url?: string; code?: string; type?: string }) => { subject: string; text: string; html: string };

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function linkMail(subject: string, lead: string, action: string, tail: string): MailTemplate {
  return ({ appName, email, url }) => {
    const s = subject.replace("%APP_NAME%", appName);
    const l = lead.replace("%APP_NAME%", appName).replace("%EMAIL%", email);
    return {
      subject: s,
      text: `Hello,\n\n${l}\n\n${url}\n\n${tail}\n\nThanks,\nYour ${appName} team`,
      html: `<p>Hello,</p><p>${esc(l)}</p><p><a href="${esc(url ?? "")}">${esc(action)}</a></p><p>${esc(tail)}</p><p>Thanks,<br>Your ${esc(appName)} team</p>`,
    };
  };
}

export const DEFAULT_TEMPLATES: Record<MailKind, MailTemplate> = {
  signIn: linkMail("Sign in to %APP_NAME%", "We received a request to sign in to %APP_NAME% using this email address. Follow this link to sign in:", "Sign in to the app", "If you did not request this link, you can safely ignore this email."),
  resetPassword: linkMail("Reset your password for %APP_NAME%", "Follow this link to reset your %APP_NAME% password for your %EMAIL% account:", "Reset the password", "If you did not ask to reset your password, you can ignore this email."),
  verifyEmail: linkMail("Verify your email for %APP_NAME%", "Follow this link to verify your email address:", "Verify the email address", "If you did not ask to verify this address, you can ignore this email."),
  verifyAndChangeEmail: linkMail("Verify your new email for %APP_NAME%", "Follow this link to verify %EMAIL% as the new email address of your %APP_NAME% account:", "Verify the new address", "If you did not ask to change your email, you can ignore this email."),
  otp: ({ appName, code }) => ({
    subject: `Your ${appName} code`,
    text: `Your ${appName} code is ${code}. It expires in a few minutes. If you did not ask for it, ignore this email.`,
    html: `<p>Your ${esc(appName)} code is <strong>${esc(code ?? "")}</strong>.</p><p>It expires in a few minutes. If you did not ask for it, ignore this email.</p>`,
  }),
};

/** The server's `email` senders from one mailer. */
export function mailerEmailSenders(mailer: Mailer, opts: { appName?: string; templates?: Partial<Record<MailKind, MailTemplate>> } = {}): EmailSenders {
  const appName = opts.appName ?? "the app";
  const t = { ...DEFAULT_TEMPLATES, ...(opts.templates ?? {}) };
  const send = async (kind: MailKind, to: string, input: { url?: string; code?: string; type?: string }) => {
    const m = t[kind]({ appName, email: to, ...input });
    await mailer.send({ to, kind, ...m });
  };
  return {
    sendSignInLink: ({ email, url }) => send("signIn", email, { url }),
    sendResetPassword: ({ email, url }) => send("resetPassword", email, { url }),
    sendVerificationEmail: ({ email, url }) => send("verifyEmail", email, { url }),
    sendVerifyAndChangeEmail: ({ email, url }) => send("verifyAndChangeEmail", email, { url }),
    sendOtp: ({ email, otp, type }) => send("otp", email, { code: otp, type }),
  };
}

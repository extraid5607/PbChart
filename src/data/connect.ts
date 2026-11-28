// The logic behind the "Connect broker" form, kept free of UI so it can be tested: validating what was typed, turning it into the
// request (an authenticator SECRET becomes today's 6-digit code here, in the browser), deciding what is worth saving, and whether a
// saved set is complete enough to sign in again without asking.

import type { BrokerInfo, FieldSpec } from '../../shared/protocol';
import { isTotpCode, isTotpSecret, cleanSecret, totpCode } from './totp';

export interface FormProblem {
  /** the field's key, or 'anyOf' for the "fill at least one of" rule */
  key: string;
  message: string;
}

const clean = (f: FieldSpec, v: string | undefined): string => {
  const t = (v ?? '').trim();
  // authenticator secrets are shown in groups ("abcd efgh …") — remove the grouping so the pattern and the server see one string
  return f.kind === 'totp' && isTotpSecret(t) ? cleanSecret(t) : t;
};

/** What is wrong with the form, in plain words. Empty = ready to send. */
export function validateForm(info: BrokerInfo, values: Record<string, string>): FormProblem[] {
  const out: FormProblem[] = [];
  const filled = (k: string): boolean => {
    const f = info.fields.find((x) => x.key === k);
    return !!f && clean(f, values[k]) !== '';
  };
  for (const f of info.fields) {
    const v = clean(f, values[f.key]);
    if (v === '') {
      if (f.required) out.push({ key: f.key, message: `${f.label} is needed.` });
      continue;
    }
    if (f.maxLen && v.length > f.maxLen) out.push({ key: f.key, message: `${f.label} is too long.` });
    else if (f.pattern && !new RegExp(f.pattern).test(v)) out.push({ key: f.key, message: f.kind === 'totp' ? `${f.label}: enter the 6-digit code, or the long secret text from your authenticator setup.` : `${f.label} does not look right.` });
  }
  if (info.anyOf && info.anyOf.length > 0 && !info.anyOf.some(filled)) {
    const names = info.anyOf.map((k) => info.fields.find((f) => f.key === k)?.label ?? k);
    out.push({ key: 'anyOf', message: `Fill in at least one of: ${names.join(' or ')}.` });
  }
  return out;
}

/** The fields to POST: empty ones dropped, an authenticator secret replaced by this moment's code (the secret never leaves the browser). */
export async function toRequestFields(info: BrokerInfo, values: Record<string, string>, nowMs: number): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const f of info.fields) {
    const v = clean(f, values[f.key]);
    if (v === '') continue;
    out[f.key] = f.kind === 'totp' && !isTotpCode(v) && isTotpSecret(v) ? await totpCode(v, nowMs) : v;
  }
  return out;
}

/**
 * What is worth remembering: everything typed, EXCEPT a one-time 6-digit code (useless tomorrow, and saving it would make the next
 * automatic sign-in fail). A pasted authenticator secret is kept — it is what lets the next visit sign in by itself.
 */
export function toSavedFields(info: BrokerInfo, values: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of info.fields) {
    const v = clean(f, values[f.key]);
    if (v === '') continue;
    if (f.kind === 'totp' && isTotpCode(v)) continue;
    out[f.key] = v;
  }
  return out;
}

/** Can these saved details sign in with no typing at all? (A code that expires cannot be saved, so only a secret counts.) */
export function canSignInAgain(info: BrokerInfo, saved: Record<string, string>): boolean {
  return validateForm(info, saved).length === 0;
}

/** Which of the fields (typed or saved) are NOT sent to the server as typed, for the plain-words disclosure in the form. */
export const staysInBrowser = (f: FieldSpec): boolean => f.stays === 'browser';

/** Reads the hub's reply to POST /api/in/connect so the UI can tell "wrong details" from "server problem". */
export class ConnectError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ConnectError';
  }
  /** the broker said no to these details: do not retry them automatically */
  get rejected(): boolean {
    return this.code === 'login_rejected';
  }
  /** wait before trying again (the hub or the broker is limiting attempts) */
  get throttled(): boolean {
    return this.status === 429;
  }
  /** a temporary problem (server asleep, broker unreachable, busy): the SAME details may work a little later */
  get retryable(): boolean {
    return this.code === 'broker_unreachable' || this.code === 'busy' || this.code === 'network';
  }
}

/** The form was filled in wrongly — thrown before anything is sent. */
export class FormError extends Error {
  constructor(readonly problems: FormProblem[]) {
    super(problems.map((p) => p.message).join(' '));
    this.name = 'FormError';
  }
}

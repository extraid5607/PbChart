// Validation of what the browser sends to POST /api/in/connect. Every value is checked against the broker's published field list
// (unknown keys are rejected, lengths and patterns enforced) — a connect request is never passed on unchecked.

import type { BrokerInfo } from '../../shared/protocol';

export class FieldError extends Error {
  constructor(
    message: string,
    readonly field?: string,
  ) {
    super(message);
    this.name = 'FieldError';
  }
}

const CONTROL = /[\u0000-\u001f\u007f]/;
const DEFAULT_MAX = 300;

/** Returns the cleaned values (trimmed, only known keys, empty optional fields omitted) or throws FieldError. */
export function validateFields(info: BrokerInfo, input: unknown): Record<string, string> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new FieldError('fields must be an object');
  const raw = input as Record<string, unknown>;
  const known = new Map(info.fields.map((f) => [f.key, f]));
  for (const k of Object.keys(raw)) if (!known.has(k)) throw new FieldError(`unknown field "${k.slice(0, 30)}"`, k.slice(0, 30));
  const out: Record<string, string> = {};
  for (const f of info.fields) {
    const v = raw[f.key];
    if (v === undefined || v === null || v === '') {
      if (f.required) throw new FieldError(`${f.label} is required`, f.key);
      continue;
    }
    if (typeof v !== 'string') throw new FieldError(`${f.label} must be text`, f.key);
    const t = v.trim();
    if (t === '') {
      if (f.required) throw new FieldError(`${f.label} is required`, f.key);
      continue;
    }
    if (t.length > (f.maxLen ?? DEFAULT_MAX)) throw new FieldError(`${f.label} is too long`, f.key);
    if (CONTROL.test(t)) throw new FieldError(`${f.label} has characters that are not allowed`, f.key);
    if (f.pattern && !new RegExp(f.pattern).test(t)) throw new FieldError(`${f.label} does not look right`, f.key);
    out[f.key] = t;
  }
  if (info.anyOf && !info.anyOf.some((k) => out[k] !== undefined)) {
    const names = info.anyOf.map((k) => known.get(k)?.label ?? k).join(' or ');
    throw new FieldError(`Fill in ${names}`, info.anyOf[0]);
  }
  return out;
}

/**
 * The fingerprint of a resolved harness.
 *
 * A turn records the hash of the spec it ran under, so "what was this answer
 * allowed to do?" has an exact answer rather than a guess about a settings file
 * that has since changed. The hash is over canonical JSON, so two specs that
 * differ only in key order are the same spec and a spec that changes in any way
 * is a different one.
 *
 * There is no version ledger any more. A stored copy of every harness was audit
 * data nobody read, and the per-turn hash is the part the resume check needs.
 */
import {createHash} from 'node:crypto';

import type {HarnessSpec} from './spec.js';

/**
 * A JSON encoding that does not depend on property insertion order.
 *
 * `JSON.stringify` preserves insertion order, and two objects built by two code
 * paths can carry the same fields in a different order. Hashing that difference
 * would make a no-op edit look like a new harness.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => sortValue(entry));
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry !== undefined) {
        sorted[key] = sortValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

/** The canonical fingerprint of a resolved spec. */
export function harnessHash(spec: HarnessSpec): string {
  return createHash('sha256').update(canonicalJson(spec)).digest('hex');
}

/**
 * Signed Job Feed: Signing and Verification
 *
 * The cryptographic half of the job feed, deliberately free of HTML and
 * filesystem dependencies so the /api/health function can verify the
 * published feed without loading the sanitizer (sanitize-html pulls in an
 * ESM-only parser that Netlify's function runtime cannot require()).
 *
 * Contract with the WordPress plugin (DriveHR_Feed_Sync, 2.2.0+):
 * - `jobs.json`: JSON object with `jobs` (array) and `timestamp` (ISO 8601).
 * - `jobs.json.sig`: `sha256=<hex HMAC-SHA256 of the exact jobs.json bytes>`,
 *   keyed with WEBHOOK_SECRET and compared with hash_equals().
 *
 * @module job-feed-signature
 * @since 1.10.5
 * @see {@link ./job-feed.ts} for building and writing the feed
 */

import { createHmac, timingSafeEqual } from 'crypto';
import type { NormalizedJob } from '../types/job.js';

/** File name of the feed; the signature is published next to it with `.sig` */
export const FEED_FILE_NAME = 'jobs.json';

/** Suffix of the detached signature file */
export const SIGNATURE_SUFFIX = '.sig';

/**
 * Payload shared by the feed and the legacy webhook.
 *
 * @since 1.10.5
 */
export interface JobSyncPayload {
  readonly source: string;
  readonly jobs: readonly NormalizedJob[];
  readonly timestamp: string;
  readonly total_count: number;
}

/**
 * A serialized feed and the signature over its exact bytes.
 *
 * @since 1.10.5
 */
export interface SignedFeed {
  /** Exact bytes to publish as jobs.json */
  readonly body: string;
  /** Contents of jobs.json.sig: `sha256=<hex>` */
  readonly signature: string;
}

/**
 * Result of verifying a published feed.
 *
 * @since 1.10.5
 */
export type FeedVerification =
  | { readonly valid: true; readonly payload: JobSyncPayload; readonly timestampMs: number }
  | { readonly valid: false; readonly reason: string };

/**
 * Compute the plugin-compatible signature over exact bytes.
 *
 * @param body - Exact feed bytes
 * @param secret - Shared WEBHOOK_SECRET
 * @returns `sha256=<hex>`
 * @since 1.10.5
 */
function computeSignature(body: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
}

/**
 * Serialize a payload and sign the exact bytes.
 *
 * The body is pretty-printed for people browsing the job-data branch; the
 * signature covers exactly that text, including the trailing newline.
 *
 * @param payload - Payload to publish
 * @param secret - Shared WEBHOOK_SECRET (never written anywhere)
 * @returns Feed body and signature
 * @throws {Error} When the secret is empty
 * @example
 * ```typescript
 * const feed = signFeed(buildJobSyncPayload(jobs, 'github-actions'), secret);
 * ```
 * @since 1.10.5
 */
export function signFeed(payload: JobSyncPayload, secret: string): SignedFeed {
  if (!secret) {
    throw new Error('Cannot sign feed: webhook secret is empty');
  }
  const body = `${JSON.stringify(payload, null, 2)}\n`;
  return { body, signature: computeSignature(body, secret) };
}

/**
 * Narrow parsed JSON to the feed payload shape the plugin accepts.
 *
 * @param value - Parsed JSON
 * @returns Whether the value has a jobs array and a string timestamp
 * @since 1.10.5
 */
function isJobSyncPayload(value: unknown): value is JobSyncPayload {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return Array.isArray(record['jobs']) && typeof record['timestamp'] === 'string';
}

/**
 * Verify a published feed the same way the WordPress plugin does.
 *
 * Checks the HMAC over the exact bytes with a timing-safe comparison, then
 * the JSON shape and timestamp. Used by the health check so a feed that
 * WordPress would reject is reported before it matters.
 *
 * @param body - Exact feed bytes as served
 * @param signature - Signature file contents (surrounding whitespace ignored)
 * @param secret - Shared WEBHOOK_SECRET
 * @returns Valid payload with its timestamp, or the reason it is invalid
 * @example
 * ```typescript
 * const result = verifySignedFeed(body, sig, secret);
 * if (!result.valid) console.warn(result.reason);
 * ```
 * @since 1.10.5
 */
export function verifySignedFeed(
  body: string,
  signature: string,
  secret: string
): FeedVerification {
  const expected = Buffer.from(computeSignature(body, secret), 'utf8');
  const actual = Buffer.from(signature.trim(), 'utf8');
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return { valid: false, reason: 'Signature does not match' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { valid: false, reason: 'Feed is not valid JSON' };
  }
  if (!isJobSyncPayload(parsed)) {
    return { valid: false, reason: 'Feed is missing jobs or timestamp' };
  }

  const timestampMs = Date.parse(parsed.timestamp);
  if (Number.isNaN(timestampMs)) {
    return { valid: false, reason: 'Feed timestamp is not a valid date' };
  }
  return { valid: true, payload: parsed, timestampMs };
}

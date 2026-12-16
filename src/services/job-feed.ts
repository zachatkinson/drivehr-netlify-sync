/**
 * Signed Job Feed
 *
 * Builds, signs, verifies and writes the job feed that WordPress pulls.
 *
 * Pull mode exists because the WordPress host's bot protection (Imunify360)
 * intermittently answers inbound webhook POSTs from GitHub Actions runners
 * with an HTML challenge page. Outbound fetches from WordPress are never
 * challenged, so the scraper publishes a signed file and the plugin
 * (DriveHR_Feed_Sync, plugin 2.2.0+) fetches it on a schedule.
 *
 * Contract with the plugin (must not change without a plugin release):
 * - `jobs.json`: JSON object with `jobs` (array) and `timestamp` (ISO 8601).
 *   The plugin rejects feeds whose timestamp is older than 7 days.
 * - `jobs.json.sig`: `sha256=<hex HMAC-SHA256 of the exact jobs.json bytes>`,
 *   keyed with the shared WEBHOOK_SECRET and compared with hash_equals().
 *
 * The timestamp lives inside the signed bytes, so a replayed old feed
 * cannot be made to look fresh.
 *
 * @module job-feed
 * @since 1.10.5
 * @see {@link ../scripts/scrape-and-sync.ts} for the publisher
 * @see {@link ./health-check-service.ts} for the verifier in production
 */

import { createHmac, timingSafeEqual } from 'crypto';
import { mkdir, writeFile } from 'fs/promises';
import { join } from 'path';
import { sanitizeJobDescription } from '../lib/html-sanitizer.js';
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
 * Build the sync payload from scraped jobs.
 *
 * Descriptions are third-party HTML, so they are reduced to safe formatting
 * before anything is signed: the signature must never vouch for markup this
 * pipeline has not vetted. WordPress applies wp_kses_post() again.
 *
 * @param jobs - Normalized jobs from the scraper
 * @param source - Origin label recorded in the payload
 * @param now - Time the payload is created
 * @returns Payload ready to serialize
 * @example
 * ```typescript
 * const payload = buildJobSyncPayload(result.jobs, 'github-actions');
 * ```
 * @since 1.10.5
 */
export function buildJobSyncPayload(
  jobs: readonly NormalizedJob[],
  source: string,
  now: Date = new Date()
): JobSyncPayload {
  const safeJobs = jobs.map(job => ({
    ...job,
    description: sanitizeJobDescription(job.description),
  }));
  return {
    source,
    jobs: safeJobs,
    timestamp: now.toISOString(),
    total_count: safeJobs.length,
  };
}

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

/**
 * Write the feed and its signature into a directory.
 *
 * @param feed - Signed feed
 * @param directory - Output directory (created if missing)
 * @returns Paths of the two files written
 * @example
 * ```typescript
 * await writeSignedFeed(feed, 'feed');
 * ```
 * @since 1.10.5
 */
export async function writeSignedFeed(
  feed: SignedFeed,
  directory: string
): Promise<{ feedPath: string; signaturePath: string }> {
  await mkdir(directory, { recursive: true });
  const feedPath = join(directory, FEED_FILE_NAME);
  const signaturePath = `${feedPath}${SIGNATURE_SUFFIX}`;
  await writeFile(feedPath, feed.body, 'utf8');
  await writeFile(signaturePath, feed.signature, 'utf8');
  return { feedPath, signaturePath };
}

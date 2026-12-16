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

import { mkdir, writeFile } from 'fs/promises';
import { join } from 'path';
import { sanitizeJobDescription } from '../lib/html-sanitizer.js';
import type { NormalizedJob } from '../types/job.js';
import {
  FEED_FILE_NAME,
  SIGNATURE_SUFFIX,
  type JobSyncPayload,
  type SignedFeed,
} from './job-feed-signature.js';

export {
  FEED_FILE_NAME,
  SIGNATURE_SUFFIX,
  signFeed,
  verifySignedFeed,
  type FeedVerification,
  type JobSyncPayload,
  type SignedFeed,
} from './job-feed-signature.js';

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

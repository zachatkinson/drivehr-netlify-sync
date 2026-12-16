/**
 * Signed Job Feed Test Suite
 *
 * Tests the feed that WordPress pulls in pull mode, using real crypto and
 * real files. The contract with the WordPress plugin (DriveHR_Feed_Sync) is
 * checked by running the plugin's own PHP verification logic against the
 * output, when a PHP binary is available.
 *
 * Test Features:
 * - Payload building and description sanitization
 * - Signature format and exact-bytes signing
 * - Verification: valid feeds, tampering, wrong secret, malformed content
 * - Writing jobs.json and jobs.json.sig to disk
 * - Cross-language check against the plugin's hash_hmac/hash_equals code
 *
 * @example
 * ```typescript
 * pnpm test test/services/job-feed.test.ts -- -t "plugin"
 * ```
 *
 * @module job-feed-test-suite
 * @since 1.10.5
 * @see {@link ../../src/services/job-feed.ts} for the module being tested
 * @see {@link ../../wordpress-connection/drivehr-webhook/includes/class-feed-sync.php} for the consumer
 * @see {@link ../../CLAUDE.md} for testing standards and practices
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { createHmac } from 'crypto';
import { mkdtemp, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  FEED_FILE_NAME,
  SIGNATURE_SUFFIX,
  buildJobSyncPayload,
  signFeed,
  verifySignedFeed,
  writeSignedFeed,
} from '../../src/services/job-feed.js';
import type { NormalizedJob } from '../../src/types/job.js';
import { BaseTestUtils } from '../shared/base-test-utils.js';

/**
 * Job feed test utilities
 *
 * Extends BaseTestUtils with job and secret factories for feed tests.
 *
 * @since 1.10.5
 */
class JobFeedTestUtils extends BaseTestUtils {
  /** Test-only secret, long enough to pass configuration checks */
  static readonly SECRET = 'test-feed-secret-0123456789abcdef0123456789';

  /** Fixed clock so payload timestamps are deterministic */
  static readonly NOW = new Date('2026-12-16T12:00:00.000Z');

  /**
   * Create a normalized job.
   *
   * @param overrides - Fields to replace
   * @returns A realistic normalized job
   * @example
   * ```typescript
   * const job = JobFeedTestUtils.createJob({ title: 'Mechanic' });
   * ```
   * @since 1.10.5
   */
  static createJob(overrides: Partial<NormalizedJob> = {}): NormalizedJob {
    return {
      id: 'job-1',
      title: 'Refinish Technician',
      department: 'Service',
      location: 'Woodbridge, ON',
      type: 'Full-time',
      description: '<p>Prep and paint vehicles. Café crew — 5★.</p>',
      postedDate: '2026-12-01T00:00:00.000Z',
      applyUrl: 'https://drivehris.app/careers/example/apply/1',
      source: 'drivehr',
      rawData: { id: 'job-1', title: 'Refinish Technician' },
      processedAt: '2026-12-16T11:59:00.000Z',
      ...overrides,
    };
  }

  /**
   * Sign arbitrary text the way the plugin expects.
   *
   * Lets tests sign malformed bodies that signFeed would never produce.
   *
   * @param body - Exact text to sign
   * @param secret - Shared secret
   * @returns `sha256=<hex>`
   * @example
   * ```typescript
   * const sig = JobFeedTestUtils.signRaw('not json', secret);
   * ```
   * @since 1.10.5
   */
  static signRaw(body: string, secret: string): string {
    return `sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
  }

  /**
   * Whether a PHP CLI is available for the cross-language check.
   *
   * @returns True when `php -v` runs
   * @example
   * ```typescript
   * it.runIf(JobFeedTestUtils.hasPhp())('...', () => {});
   * ```
   * @since 1.10.5
   */
  static hasPhp(): boolean {
    try {
      execFileSync('php', ['-v'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Verify files with the WordPress plugin's exact PHP logic.
   *
   * Mirrors DriveHR_Feed_Sync::run_sync_locked(): HMAC over the exact
   * bytes, hash_equals against the trimmed signature, then json_decode and
   * the jobs/timestamp checks. The secret is passed via the environment,
   * never on the command line.
   *
   * @param feedPath - Path of jobs.json
   * @param signaturePath - Path of jobs.json.sig
   * @param secret - Shared secret
   * @returns The PHP script's verdict, e.g. `ok:2`
   * @example
   * ```typescript
   * JobFeedTestUtils.verifyWithPluginPhp(feedPath, sigPath, secret); // 'ok:1'
   * ```
   * @since 1.10.5
   */
  static verifyWithPluginPhp(feedPath: string, signaturePath: string, secret: string): string {
    const php = `
      $body = file_get_contents($argv[1]);
      $signature = file_get_contents($argv[2]);
      $expected = 'sha256=' . hash_hmac('sha256', $body, getenv('FEED_SECRET'));
      if (!hash_equals($expected, trim($signature))) { echo 'bad-signature'; exit; }
      $data = json_decode($body, true);
      if (json_last_error() !== JSON_ERROR_NONE || !is_array($data)) { echo 'bad-json'; exit; }
      if (!isset($data['jobs']) || !is_array($data['jobs'])) { echo 'no-jobs'; exit; }
      if (strtotime($data['timestamp']) === false) { echo 'bad-timestamp'; exit; }
      echo 'ok:' . count($data['jobs']);
    `;
    return execFileSync('php', ['-r', php, feedPath, signaturePath], {
      env: { ...process.env, FEED_SECRET: secret },
      encoding: 'utf8',
    });
  }
}

describe('Job Feed', () => {
  const { SECRET, NOW } = JobFeedTestUtils;

  describe('when building the payload', () => {
    it('should record source, timestamp and count', () => {
      const payload = buildJobSyncPayload(
        [JobFeedTestUtils.createJob(), JobFeedTestUtils.createJob({ id: 'job-2' })],
        'github-actions',
        NOW
      );

      expect(payload.source).toBe('github-actions');
      expect(payload.timestamp).toBe('2026-12-16T12:00:00.000Z');
      expect(payload.total_count).toBe(2);
    });

    it('should strip unsafe markup from descriptions before signing', () => {
      const job = JobFeedTestUtils.createJob({
        description: '<p onclick="steal()">Hi</p><script>alert(1)</script>',
      });

      const [safe] = buildJobSyncPayload([job], 'github-actions', NOW).jobs;

      expect(safe?.description).not.toContain('<script');
      expect(safe?.description).not.toContain('onclick');
      expect(safe?.description).toContain('Hi');
    });
  });

  describe('when signing a feed', () => {
    it('should produce a sha256= signature over a newline-terminated body', () => {
      const feed = signFeed(
        buildJobSyncPayload([JobFeedTestUtils.createJob()], 'github-actions', NOW),
        SECRET
      );

      expect(feed.signature).toMatch(/^sha256=[0-9a-f]{64}$/);
      expect(feed.body.endsWith('\n')).toBe(true);
    });

    it('should refuse to sign with an empty secret', () => {
      const payload = buildJobSyncPayload([], 'github-actions', NOW);

      expect(() => signFeed(payload, '')).toThrow('webhook secret is empty');
    });
  });

  describe('when verifying a feed', () => {
    const feed = signFeed(
      buildJobSyncPayload([JobFeedTestUtils.createJob()], 'github-actions', NOW),
      SECRET
    );

    it('should accept the feed it signed and expose its timestamp', () => {
      const result = verifySignedFeed(feed.body, `${feed.signature}\n`, SECRET);

      expect(result.valid).toBe(true);
      if (result.valid) {
        expect(result.timestampMs).toBe(NOW.getTime());
        expect(result.payload.jobs).toHaveLength(1);
      }
    });

    it.each([
      ['a tampered body', feed.body.replace('Refinish', 'Hacked'), feed.signature, SECRET],
      ['a wrong secret', feed.body, feed.signature, `${SECRET}-other`],
      ['a truncated signature', feed.body, feed.signature.slice(0, 20), SECRET],
    ])('should reject %s', (_label, body, signature, secret) => {
      expect(verifySignedFeed(body, signature, secret)).toEqual({
        valid: false,
        reason: 'Signature does not match',
      });
    });

    it.each([
      ['not JSON', 'not json', 'Feed is not valid JSON'],
      [
        'missing jobs',
        JSON.stringify({ timestamp: NOW.toISOString() }),
        'Feed is missing jobs or timestamp',
      ],
      [
        'a bad timestamp',
        JSON.stringify({ jobs: [], timestamp: 'never' }),
        'Feed timestamp is not a valid date',
      ],
    ])('should reject a correctly signed feed that is %s', (_label, body, reason) => {
      // Sign the malformed body itself so only the content checks can fail.
      const signature = JobFeedTestUtils.signRaw(body, SECRET);

      expect(verifySignedFeed(body, signature, SECRET)).toEqual({ valid: false, reason });
    });
  });

  describe('when writing and cross-checking with the WordPress plugin', () => {
    let directory: string;

    beforeEach(async () => {
      directory = await mkdtemp(join(tmpdir(), 'job-feed-'));
    });

    afterEach(async () => {
      await rm(directory, { recursive: true, force: true });
    });

    it('should write jobs.json and jobs.json.sig with the exact signed bytes', async () => {
      const feed = signFeed(
        buildJobSyncPayload([JobFeedTestUtils.createJob()], 'github-actions', NOW),
        SECRET
      );

      const { feedPath, signaturePath } = await writeSignedFeed(feed, join(directory, 'feed'));

      expect(feedPath.endsWith(FEED_FILE_NAME)).toBe(true);
      expect(signaturePath).toBe(`${feedPath}${SIGNATURE_SUFFIX}`);
      expect(await readFile(feedPath, 'utf8')).toBe(feed.body);
      expect(await readFile(signaturePath, 'utf8')).toBe(feed.signature);
    });

    it.runIf(JobFeedTestUtils.hasPhp())(
      'should be accepted by the plugin PHP verification, including non-ASCII text',
      async () => {
        const feed = signFeed(
          buildJobSyncPayload(
            [
              JobFeedTestUtils.createJob(),
              JobFeedTestUtils.createJob({ id: 'job-2', title: 'Détailleur' }),
            ],
            'github-actions',
            NOW
          ),
          SECRET
        );
        const { feedPath, signaturePath } = await writeSignedFeed(feed, directory);

        expect(JobFeedTestUtils.verifyWithPluginPhp(feedPath, signaturePath, SECRET)).toBe('ok:2');
        expect(
          JobFeedTestUtils.verifyWithPluginPhp(feedPath, signaturePath, `${SECRET}-wrong`)
        ).toBe('bad-signature');
      }
    );
  });
});

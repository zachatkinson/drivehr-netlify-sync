/**
 * Health Check Test Utilities
 *
 * Shared fakes for the health check service and its Netlify handler: a
 * configuration snapshot, GitHub workflow run fixtures, and a URL-routed
 * fetch stub that returns real `Response` objects. Using real responses (not
 * hand-rolled objects) means body handling behaves exactly as in production.
 *
 * @example
 * ```typescript
 * const fetch = HealthCheckTestUtils.createFetchStub({ wordpress: 405 });
 * const result = await checkWordPressEndpoint(HealthCheckTestUtils.createEnvironment(), { fetch, now }, opts);
 * ```
 *
 * @module health-check-test-utils
 * @since 1.10.3
 * @see {@link ../../src/services/health-check-service.ts} for the code under test
 * @see {@link ../../CLAUDE.md} for testing standards and practices
 */

import { vi, type Mock } from 'vitest';
import { BaseTestUtils } from './base-test-utils.js';
import type { FetchLike, HealthCheckEnvironment } from '../../src/services/health-check-service.js';
import { buildJobSyncPayload, signFeed, type SignedFeed } from '../../src/services/job-feed.js';

/**
 * How the fetch stub answers one upstream: an HTTP status, a GitHub runs
 * body, or a network failure.
 *
 * @since 1.10.3
 */
export type UpstreamBehaviour =
  number | { runs: GitHubRunFixture[] } | { feed: SignedFeed } | 'network-error';

/**
 * Minimal GitHub workflow run as returned by the Actions API.
 *
 * @since 1.10.3
 */
export interface GitHubRunFixture {
  status: 'completed' | 'in_progress' | 'queued';
  conclusion: 'success' | 'failure' | 'cancelled' | null;
  updated_at: string;
}

/**
 * Fixed "current time" used across health tests: 2026-12-16T12:00:00Z.
 *
 * @since 1.10.3
 */
export const HEALTH_TEST_NOW = Date.parse('2026-12-16T12:00:00Z');

/**
 * Health check test utilities
 *
 * Extends BaseTestUtils with fixtures and a routed fetch stub for the
 * health check service and handler. Maintains DRY principles: both test
 * suites build their scenarios from these helpers.
 *
 * @since 1.10.3
 */
export class HealthCheckTestUtils extends BaseTestUtils {
  /** Test webhook URL (never a real endpoint) */
  static readonly WP_URL = 'https://wp.example.test/webhook/drivehr-sync';
  /** Test secret meeting the 32-character minimum */
  static readonly SECRET = 'health-test-secret-0123456789abcdefghij';

  /**
   * Create a valid configuration snapshot, with optional overrides.
   *
   * @param overrides - Fields to replace
   * @returns Configuration snapshot for the checks
   * @example
   * ```typescript
   * HealthCheckTestUtils.createEnvironment({ driveHrCompanyId: undefined });
   * ```
   * @since 1.10.3
   */
  static createEnvironment(
    overrides: Partial<HealthCheckEnvironment> = {}
  ): HealthCheckEnvironment {
    return {
      environment: 'production',
      wpApiUrl: this.WP_URL,
      webhookSecret: this.SECRET,
      driveHrCompanyId: 'company-123',
      githubRepository: 'owner/repo',
      githubToken: 'ghs_testtoken',
      ...overrides,
    };
  }

  /**
   * Create a workflow run that finished the given number of hours before
   * {@link HEALTH_TEST_NOW}.
   *
   * @param hoursAgo - Age of the run
   * @param conclusion - Run conclusion
   * @returns Completed run fixture
   * @example
   * ```typescript
   * HealthCheckTestUtils.run(2, 'success');
   * ```
   * @since 1.10.3
   */
  static run(
    hoursAgo: number,
    conclusion: GitHubRunFixture['conclusion'] = 'success'
  ): GitHubRunFixture {
    return {
      status: 'completed',
      conclusion,
      updated_at: new Date(HEALTH_TEST_NOW - hoursAgo * 3_600_000).toISOString(),
    };
  }

  /**
   * Create a feed signed with {@link SECRET}, published `hoursAgo` before
   * {@link HEALTH_TEST_NOW}.
   *
   * @param hoursAgo - Age of the feed
   * @param secret - Signing secret (pass a different one to simulate a mismatch)
   * @returns Signed feed with no jobs
   * @example
   * ```typescript
   * HealthCheckTestUtils.createFetchStub({ feed: { feed: HealthCheckTestUtils.feed(20) } });
   * ```
   * @since 1.10.5
   */
  static feed(hoursAgo = 1, secret: string = this.SECRET): SignedFeed {
    const publishedAt = new Date(HEALTH_TEST_NOW - hoursAgo * 3_600_000);
    return signFeed(buildJobSyncPayload([], 'github-actions', publishedAt), secret);
  }

  /**
   * Create a fetch stub that routes by URL to GitHub, the feed, WordPress or
   * DriveHR.
   *
   * Unspecified upstreams default to a healthy answer: a fresh successful
   * run, a fresh validly signed feed, 405 from WordPress and 200 from DriveHR.
   *
   * @param behaviour - Per-upstream answers
   * @returns Vitest mock usable as {@link FetchLike}
   * @example
   * ```typescript
   * const fetch = HealthCheckTestUtils.createFetchStub({ github: 403 });
   * ```
   * @since 1.10.3
   */
  static createFetchStub(
    behaviour: {
      github?: UpstreamBehaviour;
      feed?: UpstreamBehaviour;
      wordpress?: UpstreamBehaviour;
      drivehr?: UpstreamBehaviour;
    } = {}
  ): Mock<FetchLike> {
    const pick = (url: string): UpstreamBehaviour => {
      if (url.startsWith('https://api.github.com/')) {
        return behaviour.github ?? { runs: [this.run(1)] };
      }
      if (url.startsWith('https://raw.githubusercontent.com/')) {
        return behaviour.feed ?? { feed: this.feed() };
      }
      if (url.startsWith(this.WP_URL)) return behaviour.wordpress ?? 405;
      if (url.startsWith('https://drivehris.app/')) return behaviour.drivehr ?? 200;
      throw new Error(`Unexpected URL in health test: ${url}`);
    };

    return vi.fn<FetchLike>(async (input: string) => {
      const answer = pick(input);
      if (answer === 'network-error') throw new TypeError('fetch failed');
      if (typeof answer === 'number') return new Response('body', { status: answer });
      if ('feed' in answer) {
        const text = input.endsWith('.sig') ? answer.feed.signature : answer.feed.body;
        return new Response(text, { status: 200 });
      }
      return new Response(JSON.stringify({ workflow_runs: answer.runs }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
  }

  /**
   * Build injected dependencies with a fixed clock.
   *
   * @param fetchStub - Fetch implementation to inject
   * @param env - Configuration snapshot to inject
   * @returns Dependencies for HealthCheckService and the check functions
   * @example
   * ```typescript
   * const deps = HealthCheckTestUtils.createDependencies(HealthCheckTestUtils.createFetchStub());
   * ```
   * @since 1.10.3
   */
  static createDependencies(
    fetchStub: FetchLike,
    env: HealthCheckEnvironment = this.createEnvironment()
  ): { fetch: FetchLike; now: () => number; getEnvironment: () => HealthCheckEnvironment } {
    return { fetch: fetchStub, now: () => HEALTH_TEST_NOW, getEnvironment: () => env };
  }
}

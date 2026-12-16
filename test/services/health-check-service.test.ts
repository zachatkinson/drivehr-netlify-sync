/**
 * Health Check Service Test Suite
 *
 * Tests the real health check logic (no module mocks) with an injected
 * fetch and a fixed clock. Covers each check, the freshness grading that
 * would have caught the November 2026 outage, status aggregation, caching,
 * and that results never disclose URLs or secrets.
 *
 * Test Features:
 * - Configuration validation reports variable names, never values
 * - Sync freshness grading against the 6-hour scraper schedule
 * - WordPress (expects 405) and DriveHR (expects 2xx) reachability probes
 * - Critical vs non-critical aggregation
 * - Report caching and in-flight request sharing
 *
 * @example
 * ```typescript
 * pnpm test test/services/health-check-service.test.ts -- -t "sync freshness"
 * ```
 *
 * @module health-check-service-test-suite
 * @since 1.10.3
 * @see {@link ../../src/services/health-check-service.ts} for the service being tested
 * @see {@link ../../CLAUDE.md} for testing standards and practices
 */

import { describe, it, expect } from 'vitest';
import {
  aggregateStatus,
  checkConfiguration,
  checkDriveHrCareersPage,
  checkSyncFreshness,
  checkWordPressEndpoint,
  DEFAULT_HEALTH_CHECK_OPTIONS,
  gradeSyncFreshness,
  HealthCheckService,
  type CheckResult,
} from '../../src/services/health-check-service.js';
import {
  HEALTH_TEST_NOW,
  HealthCheckTestUtils as Utils,
} from '../shared/health-check-test-utils.js';

const options = DEFAULT_HEALTH_CHECK_OPTIONS;
const now = (): number => HEALTH_TEST_NOW;

describe('HealthCheckService', () => {
  describe('checkConfiguration', () => {
    describe('when every required variable is valid', () => {
      it('should report healthy and critical', () => {
        const result = checkConfiguration(Utils.createEnvironment(), now);

        expect(result).toMatchObject({ name: 'configuration', status: 'healthy', critical: true });
      });
    });

    describe('when variables are missing or invalid', () => {
      it('should report unhealthy naming each problem without exposing values', () => {
        const result = checkConfiguration(
          Utils.createEnvironment({
            wpApiUrl: 'not a url',
            webhookSecret: 'short-secret',
            driveHrCompanyId: undefined,
          }),
          now
        );

        expect(result.status).toBe('unhealthy');
        expect(result.error).toContain('WP_API_URL invalid');
        expect(result.error).toContain('WEBHOOK_SECRET missing or too short');
        expect(result.error).toContain('DRIVEHR_COMPANY_ID missing');
        expect(JSON.stringify(result)).not.toContain('short-secret');
      });
    });
  });

  describe('gradeSyncFreshness', () => {
    describe('when the newest success is within the warning threshold', () => {
      it('should report healthy with the success time and age', () => {
        const result = gradeSyncFreshness([Utils.run(2)], HEALTH_TEST_NOW, options);

        expect(result.status).toBe('healthy');
        expect(result.details).toMatchObject({ age_hours: 2, latest_conclusion: 'success' });
      });
    });

    describe('when one scheduled run has been missed', () => {
      it('should report degraded once past the warning threshold', () => {
        const result = gradeSyncFreshness([Utils.run(9)], HEALTH_TEST_NOW, options);

        expect(result.status).toBe('degraded');
        expect(result.error).toBe('Last successful sync was 9h ago');
      });
    });

    describe('when the sync has stopped (the November 2026 outage)', () => {
      it('should report unhealthy once past the failure threshold', () => {
        const threeWeeks = 24 * 19;
        const result = gradeSyncFreshness([Utils.run(threeWeeks)], HEALTH_TEST_NOW, options);

        expect(result.status).toBe('unhealthy');
      });
    });

    describe('when there is no successful run at all', () => {
      it('should report unhealthy with the latest conclusion', () => {
        const result = gradeSyncFreshness(
          [Utils.run(1, 'failure'), Utils.run(7, 'failure')],
          HEALTH_TEST_NOW,
          options
        );

        expect(result.status).toBe('unhealthy');
        expect(result.details).toEqual({ latest_conclusion: 'failure' });
      });
    });

    describe('when the latest run failed but the last success is recent', () => {
      it('should report degraded so the failure surfaces before data goes stale', () => {
        const result = gradeSyncFreshness(
          [Utils.run(0.5, 'failure'), Utils.run(6.5)],
          HEALTH_TEST_NOW,
          options
        );

        expect(result.status).toBe('degraded');
        expect(result.error).toBe('Most recent scraper run concluded: failure');
      });
    });

    describe('when the newest run is still in progress', () => {
      it('should grade the latest completed run instead', () => {
        const inProgress = { status: 'in_progress' as const, conclusion: null, updated_at: '' };
        const result = gradeSyncFreshness([inProgress, Utils.run(3)], HEALTH_TEST_NOW, options);

        expect(result.status).toBe('healthy');
        expect(result.details).toMatchObject({ latest_conclusion: 'success' });
      });
    });
  });

  describe('checkSyncFreshness', () => {
    describe('when the GitHub API answers', () => {
      it('should query the scraper workflow on main with the token', async () => {
        const fetch = Utils.createFetchStub();

        const result = await checkSyncFreshness(Utils.createEnvironment(), { fetch, now }, options);

        expect(result).toMatchObject({ name: 'sync_freshness', status: 'healthy', critical: true });
        const [url, init] = fetch.mock.calls[0] ?? [];
        expect(url).toContain('/repos/owner/repo/actions/workflows/scrape-jobs.yml/runs');
        expect(url).toContain('branch=main');
        expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer ghs_testtoken');
      });
    });

    describe('when freshness cannot be verified', () => {
      it.each([
        ['the repository is not configured', { githubRepository: undefined }, {}],
        ['the GitHub API rejects the request', {}, { github: 403 }],
        ['the GitHub API is unreachable', {}, { github: 'network-error' as const }],
      ])(
        'should report degraded, not unhealthy, when %s',
        async (_label, envOverrides, upstream) => {
          const fetch = Utils.createFetchStub(upstream);

          const result = await checkSyncFreshness(
            Utils.createEnvironment(envOverrides),
            { fetch, now },
            options
          );

          expect(result.status).toBe('degraded');
          expect(result.error).toMatch(/^Cannot verify sync/);
        }
      );
    });
  });

  describe('reachability probes', () => {
    describe('when WordPress answers the probe', () => {
      it.each([
        [405, 'healthy'],
        [200, 'degraded'],
        [500, 'degraded'],
      ] as const)('should map HTTP %i to %s', async (status, expected) => {
        const fetch = Utils.createFetchStub({ wordpress: status });

        const result = await checkWordPressEndpoint(
          Utils.createEnvironment(),
          { fetch, now },
          options
        );

        expect(result).toMatchObject({ status: expected, critical: false });
        expect(JSON.stringify(result)).not.toContain(Utils.WP_URL);
      });
    });

    describe('when DriveHR answers the probe', () => {
      it.each([
        [200, 'healthy'],
        [503, 'degraded'],
        ['network-error', 'degraded'],
      ] as const)('should map %s to %s', async (answer, expected) => {
        const fetch = Utils.createFetchStub({ drivehr: answer });

        const result = await checkDriveHrCareersPage(
          Utils.createEnvironment(),
          { fetch, now },
          options
        );

        expect(result).toMatchObject({ status: expected, critical: false });
        expect(JSON.stringify(result)).not.toContain('company-123');
      });
    });
  });

  describe('aggregateStatus', () => {
    const check = (status: CheckResult['status'], critical: boolean): CheckResult => ({
      name: 'x',
      status,
      critical,
      responseTime: 0,
    });

    it.each([
      ['all checks are healthy', [check('healthy', true), check('healthy', false)], 'healthy'],
      [
        'a non-critical check is degraded',
        [check('healthy', true), check('degraded', false)],
        'degraded',
      ],
      [
        'a non-critical check is unhealthy',
        [check('healthy', true), check('unhealthy', false)],
        'degraded',
      ],
      [
        'a critical check is unhealthy',
        [check('unhealthy', true), check('healthy', false)],
        'unhealthy',
      ],
    ] as const)('should return the right status when %s', (_label, checks, expected) => {
      expect(aggregateStatus(checks)).toBe(expected);
    });
  });

  describe('getReport', () => {
    describe('when called repeatedly within the cache window', () => {
      it('should contact upstreams once and reuse the report', async () => {
        const fetch = Utils.createFetchStub();
        const service = new HealthCheckService(Utils.createDependencies(fetch));

        const first = await service.getReport();
        const second = await service.getReport();

        expect(second).toBe(first);
        expect(fetch).toHaveBeenCalledTimes(3);
      });
    });

    describe('when called concurrently', () => {
      it('should share one in-flight run', async () => {
        const fetch = Utils.createFetchStub();
        const service = new HealthCheckService(Utils.createDependencies(fetch));

        const [a, b] = await Promise.all([service.getReport(), service.getReport()]);

        expect(a).toBe(b);
        expect(fetch).toHaveBeenCalledTimes(3);
      });
    });

    describe('when the cache has expired', () => {
      it('should run the checks again', async () => {
        const fetch = Utils.createFetchStub();
        let clock = HEALTH_TEST_NOW;
        const service = new HealthCheckService({
          ...Utils.createDependencies(fetch),
          now: () => clock,
        });

        await service.getReport();
        clock += options.cacheTtlMs + 1;
        await service.getReport();

        expect(fetch).toHaveBeenCalledTimes(6);
      });
    });

    describe('when everything is working', () => {
      it('should summarise four healthy checks', async () => {
        const service = new HealthCheckService(Utils.createDependencies(Utils.createFetchStub()));

        const report = await service.getReport();

        expect(report.status).toBe('healthy');
        expect(report.summary).toEqual({
          total_services: 4,
          healthy_services: 4,
          degraded_services: 0,
          unhealthy_services: 0,
        });
        expect(report.services.map(s => s.name)).toEqual([
          'configuration',
          'sync_freshness',
          'wordpress_endpoint',
          'drivehr_careers_page',
        ]);
      });
    });
  });
});

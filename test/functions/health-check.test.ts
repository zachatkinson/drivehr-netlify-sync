/**
 * Health Check Function Test Suite
 *
 * Tests the real Netlify handler for `/api/health`: HTTP method handling,
 * the mapping of health status to status codes, response headers, and that
 * responses never disclose secrets or upstream URLs. The previous suite
 * mocked this module itself and so never executed it, which hid two bugs
 * that made production report "unhealthy" permanently.
 *
 * Test Features:
 * - GET returns the JSON report; HEAD returns the status code only
 * - healthy/degraded → 200, unhealthy → 503
 * - Non-GET/HEAD methods → 405 with an Allow header
 * - Security and no-store headers on every response
 * - No secrets, tokens or URLs in the body
 *
 * @example
 * ```typescript
 * pnpm test test/functions/health-check.test.ts -- -t "HEAD"
 * ```
 *
 * @module health-check-function-test-suite
 * @since 1.0.0
 * @see {@link ../../src/functions/health-check.mts} for the handler being tested
 * @see {@link ../shared/health-check-test-utils.ts} for the shared fakes
 * @see {@link ../../CLAUDE.md} for testing standards and practices
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Context } from '@netlify/functions';
import {
  HEALTH_TEST_NOW,
  HealthCheckTestUtils as Utils,
  type UpstreamBehaviour,
} from '../shared/health-check-test-utils.js';

type Handler = (req: Request, context: Context) => Promise<Response>;

/**
 * Handler-level helpers
 *
 * Wires the shared fakes into the process environment and global fetch, and
 * loads a fresh copy of the handler so its per-instance cache starts empty.
 *
 * @since 1.10.3
 */
class HealthHandlerTestUtils {
  /**
   * Configure environment and fetch, then import a fresh handler.
   *
   * @param upstream - Per-upstream behaviour for the fetch stub
   * @param env - Environment variables to set (defaults are valid)
   * @returns The handler and the fetch stub
   * @example
   * ```typescript
   * const { handler } = await HealthHandlerTestUtils.loadHandler({ github: 403 });
   * ```
   * @since 1.10.3
   */
  static async loadHandler(
    upstream: Parameters<typeof Utils.createFetchStub>[0] = {},
    env: Record<string, string | undefined> = {}
  ): Promise<{ handler: Handler; fetch: ReturnType<typeof Utils.createFetchStub> }> {
    const values = {
      ENVIRONMENT: 'production',
      WP_API_URL: Utils.WP_URL,
      WEBHOOK_SECRET: Utils.SECRET,
      DRIVEHR_COMPANY_ID: 'company-123',
      GITHUB_REPOSITORY: 'owner/repo',
      GITHUB_TOKEN: 'ghs_testtoken',
      ...env,
    };
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) vi.stubEnv(key, '');
      else vi.stubEnv(key, value);
    }
    const fetch = Utils.createFetchStub(upstream);
    vi.stubGlobal('fetch', fetch);
    vi.resetModules();
    const module = (await import('../../src/functions/health-check.mts')) as { default: Handler };
    return { handler: module.default, fetch };
  }

  /**
   * Call the handler with the given method.
   *
   * @param handler - Handler under test
   * @param method - HTTP method
   * @returns Handler response
   * @example
   * ```typescript
   * const res = await HealthHandlerTestUtils.call(handler, 'HEAD');
   * ```
   * @since 1.10.3
   */
  static call(handler: Handler, method = 'GET'): Promise<Response> {
    return handler(
      new Request('https://drivehr-sync.example/api/health', { method }),
      {} as Context
    );
  }
}

describe('Health Check Function', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(HEALTH_TEST_NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  describe('when the function module is loaded', () => {
    it('should not load the HTML sanitizer, whose ESM-only parser breaks the Netlify runtime', async () => {
      vi.resetModules();
      vi.doMock('../../src/lib/html-sanitizer.js', () => {
        throw new Error('health check must not import the HTML sanitizer');
      });

      try {
        await expect(import('../../src/functions/health-check.mts')).resolves.toBeDefined();
      } finally {
        vi.doUnmock('../../src/lib/html-sanitizer.js');
      }
    });
  });

  describe('when the sync is working', () => {
    it('should return 200 with a healthy JSON report', async () => {
      const { handler } = await HealthHandlerTestUtils.loadHandler();

      const response = await HealthHandlerTestUtils.call(handler);
      const body = (await response.json()) as { status: string; services: unknown[] };

      expect(response.status).toBe(200);
      expect(body.status).toBe('healthy');
      expect(body.services).toHaveLength(5);
    });

    it('should send security headers and forbid caching', async () => {
      const { handler } = await HealthHandlerTestUtils.loadHandler();

      const response = await HealthHandlerTestUtils.call(handler);

      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(response.headers.get('X-Frame-Options')).toBe('DENY');
      expect(response.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
    });

    it('should not disclose secrets, tokens or upstream URLs', async () => {
      const { handler } = await HealthHandlerTestUtils.loadHandler();

      const text = await (await HealthHandlerTestUtils.call(handler)).text();

      for (const secret of [Utils.SECRET, 'ghs_testtoken', Utils.WP_URL, 'company-123']) {
        expect(text).not.toContain(secret);
      }
    });
  });

  describe('when only a non-critical dependency is down', () => {
    it.each<[string, { wordpress?: UpstreamBehaviour; drivehr?: UpstreamBehaviour }]>([
      ['WordPress', { wordpress: 'network-error' }],
      ['DriveHR', { drivehr: 503 }],
    ])('should return 200 degraded when %s is unreachable', async (_label, upstream) => {
      const { handler } = await HealthHandlerTestUtils.loadHandler(upstream);

      const response = await HealthHandlerTestUtils.call(handler);

      expect(response.status).toBe(200);
      expect(((await response.json()) as { status: string }).status).toBe('degraded');
    });
  });

  describe('when the sync has stopped', () => {
    it('should return 503 unhealthy', async () => {
      const { handler } = await HealthHandlerTestUtils.loadHandler({
        github: { runs: [Utils.run(24 * 19)] },
      });

      const response = await HealthHandlerTestUtils.call(handler);

      expect(response.status).toBe(503);
      expect(((await response.json()) as { status: string }).status).toBe('unhealthy');
    });
  });

  describe('when configuration is invalid', () => {
    it('should return 503 unhealthy', async () => {
      const { handler } = await HealthHandlerTestUtils.loadHandler(
        {},
        { WEBHOOK_SECRET: undefined }
      );

      const response = await HealthHandlerTestUtils.call(handler);

      expect(response.status).toBe(503);
    });
  });

  describe('when probed with HEAD', () => {
    it('should return the status code without a body', async () => {
      const { handler } = await HealthHandlerTestUtils.loadHandler({
        github: { runs: [Utils.run(24 * 19)] },
      });

      const response = await HealthHandlerTestUtils.call(handler, 'HEAD');

      expect(response.status).toBe(503);
      expect(await response.text()).toBe('');
    });
  });

  describe('when called with an unsupported method', () => {
    it.each(['POST', 'PUT', 'DELETE'])(
      'should reject %s with 405 and an Allow header',
      async method => {
        const { handler, fetch } = await HealthHandlerTestUtils.loadHandler();

        const response = await HealthHandlerTestUtils.call(handler, method);

        expect(response.status).toBe(405);
        expect(response.headers.get('Allow')).toBe('GET, HEAD');
        expect(fetch).not.toHaveBeenCalled();
      }
    );
  });

  describe('when called repeatedly', () => {
    it('should reuse the cached report instead of re-contacting upstreams', async () => {
      const { handler, fetch } = await HealthHandlerTestUtils.loadHandler();

      await HealthHandlerTestUtils.call(handler);
      await HealthHandlerTestUtils.call(handler);
      await HealthHandlerTestUtils.call(handler, 'HEAD');

      expect(fetch).toHaveBeenCalledTimes(5);
    });
  });
});

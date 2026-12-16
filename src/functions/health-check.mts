/**
 * DriveHR System Health Check - Netlify Function
 *
 * Public health endpoint for uptime monitors (`/api/health`). It reports
 * whether the DriveHR → WordPress job sync is actually working, not merely
 * whether this function is running. The checks and their grading live in
 * {@link HealthCheckService}; this handler only maps the report onto HTTP.
 *
 * Status mapping:
 * - `healthy` → 200: configuration valid and the scraper succeeded recently
 * - `degraded` → 200: sync is working, but something needs attention (the
 *   latest run failed, a dependency is unreachable, or freshness cannot be
 *   verified)
 * - `unhealthy` → 503: configuration is invalid or no successful sync within
 *   the failure threshold; monitors should alert on this
 *
 * GET returns the JSON report; HEAD returns the same status code without a
 * body, for monitors that only probe. Responses are never cached by
 * intermediaries (`Cache-Control: no-store`); the service itself caches the
 * report briefly so frequent polling cannot hammer external services.
 *
 * @example
 * ```bash
 * curl -s https://drivehr-sync.netlify.app/api/health
 * # {"status":"healthy","timestamp":"...","environment":"production",
 * #  "services":[{"name":"sync_freshness","status":"healthy","critical":true,
 * #  "responseTime":180,"details":{"last_success_at":"...","age_hours":1.4,
 * #  "latest_conclusion":"success"}}, ...],"summary":{...}}
 * ```
 *
 * @module health-check-function
 * @since 1.0.0
 * @see {@link ../services/health-check-service.ts} for the checks and thresholds
 */

import type { Context } from '@netlify/functions';
import { getEnvVar } from '../lib/env.js';
import { createLogger } from '../lib/logger.js';
import {
  HealthCheckService,
  type HealthCheckEnvironment,
  type HealthStatus,
} from '../services/health-check-service.js';
import type { SecurityHeaders } from '../types/api.js';

/**
 * Response headers for every health response.
 *
 * @since 1.0.0
 */
const RESPONSE_HEADERS: SecurityHeaders = {
  'Content-Type': 'application/json',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'geolocation=(), microphone=(), camera=()',
  'Cache-Control': 'no-store',
};

/**
 * HTTP status code for each overall health status.
 *
 * @since 1.10.3
 */
const STATUS_CODES: Readonly<Record<HealthStatus, number>> = {
  healthy: 200,
  degraded: 200,
  unhealthy: 503,
};

/**
 * Read the configuration the checks need from the environment.
 *
 * Never throws: a missing value is reported by the configuration check.
 *
 * @returns Configuration snapshot
 * @since 1.10.3
 */
function readEnvironment(): HealthCheckEnvironment {
  return {
    environment: getEnvVar('ENVIRONMENT') ?? getEnvVar('NODE_ENV') ?? 'unknown',
    wpApiUrl: getEnvVar('WP_API_URL'),
    webhookSecret: getEnvVar('WEBHOOK_SECRET'),
    driveHrCompanyId: getEnvVar('DRIVEHR_COMPANY_ID'),
    githubRepository: getEnvVar('GITHUB_REPOSITORY'),
    githubToken: getEnvVar('GITHUB_TOKEN'),
    feedUrl: getEnvVar('FEED_URL'),
  };
}

/**
 * Shared per warm instance so its short-lived report cache is effective.
 */
const healthCheckService = new HealthCheckService({
  fetch: (input, init) => fetch(input, init),
  now: () => Date.now(),
  getEnvironment: readEnvironment,
});

/**
 * Netlify function handler for the health endpoint.
 *
 * @param req - Incoming request (GET or HEAD)
 * @param _context - Netlify function context (unused)
 * @returns JSON health report (GET), status only (HEAD), or 405 for other methods
 * @example
 * ```typescript
 * const response = await handler(new Request('https://x/api/health'), context);
 * response.status; // 200 or 503
 * ```
 * @since 1.0.0
 */
export default async (req: Request, _context: Context): Promise<Response> => {
  const logger = createLogger('info', false);

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return new Response(
      JSON.stringify({ error: 'Method not allowed', timestamp: new Date().toISOString() }),
      { status: 405, headers: { ...RESPONSE_HEADERS, Allow: 'GET, HEAD' } }
    );
  }

  try {
    const report = await healthCheckService.getReport();
    const status = STATUS_CODES[report.status];

    if (report.status !== 'healthy') {
      logger.warn('Health check not healthy', {
        status: report.status,
        failing: report.services.filter(s => s.status !== 'healthy').map(s => s.name),
      });
    }

    return new Response(req.method === 'HEAD' ? null : JSON.stringify(report), {
      status,
      headers: RESPONSE_HEADERS,
    });
  } catch (error) {
    logger.error('Health check failed', { error });
    return new Response(
      req.method === 'HEAD'
        ? null
        : JSON.stringify({
            status: 'unhealthy',
            timestamp: new Date().toISOString(),
            error: 'Health check failed',
          }),
      { status: 503, headers: RESPONSE_HEADERS }
    );
  }
};

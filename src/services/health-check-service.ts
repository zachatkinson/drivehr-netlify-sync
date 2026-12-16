/**
 * Health Check Service
 *
 * Determines whether the DriveHR → WordPress job sync is actually working,
 * for uptime monitors and humans. The design follows common health-check
 * practice:
 *
 * - **Outcome over plumbing.** The critical signal is whether the scheduled
 *   scraper has succeeded recently. In November 2026 GitHub silently disabled
 *   the scraper workflow and job syncing stopped for three weeks while every
 *   reachability probe would still have passed.
 * - **Critical vs non-critical checks.** Only checks that mean "the sync is
 *   broken" (invalid configuration, stale sync) make the system unhealthy
 *   (HTTP 503). Reachability of WordPress and DriveHR is reported as
 *   degraded (HTTP 200) so a transient blip on a third-party site does not
 *   page anyone.
 * - **Bounded cost.** Probes run in parallel with a short timeout and no
 *   retries, and the whole report is cached briefly so a public endpoint
 *   cannot be used to hammer WordPress, DriveHR or the GitHub API.
 * - **Minimal disclosure.** Results carry statuses and generic messages, never
 *   URLs, secrets or configuration values.
 *
 * Dependencies (fetch, clock, environment) are injected so the real logic is
 * unit-tested without network access.
 *
 * @module health-check-service
 * @since 1.10.3
 * @see {@link ../functions/health-check.mts} for the HTTP handler
 */

// Signature-only module: must not pull in the HTML sanitizer (see its header).
import { FEED_FILE_NAME, SIGNATURE_SUFFIX, verifySignedFeed } from './job-feed-signature.js';

/**
 * Status of a single check or of the whole system.
 *
 * @since 1.10.3
 */
export type HealthStatus = 'healthy' | 'degraded' | 'unhealthy';

/**
 * Minimal fetch signature the probes depend on, satisfied by the global
 * `fetch` and by test doubles.
 *
 * @since 1.10.3
 */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Result of one health check.
 *
 * @since 1.10.3
 */
export interface CheckResult {
  /** Stable check identifier */
  readonly name: string;
  /** Outcome of this check */
  readonly status: HealthStatus;
  /** Whether a failure of this check makes the whole system unhealthy */
  readonly critical: boolean;
  /** Time the check took, in milliseconds */
  readonly responseTime: number;
  /** Generic, non-sensitive explanation when the check is not healthy */
  readonly error?: string;
  /** Non-sensitive supporting data (status codes, timestamps, ages) */
  readonly details?: Readonly<Record<string, string | number | boolean | null>>;
}

/**
 * Aggregated health report returned by the endpoint.
 *
 * @since 1.10.3
 */
export interface HealthReport {
  /** Overall status derived from all checks */
  readonly status: HealthStatus;
  /** ISO time at which the checks ran */
  readonly timestamp: string;
  /** Deployment environment name */
  readonly environment: string;
  /** Individual check results */
  readonly services: readonly CheckResult[];
  /** Counts per status */
  readonly summary: {
    readonly total_services: number;
    readonly healthy_services: number;
    readonly degraded_services: number;
    readonly unhealthy_services: number;
  };
}

/**
 * Configuration values the checks need. All optional so a missing value is
 * reported by the configuration check instead of crashing the endpoint.
 *
 * @since 1.10.3
 */
export interface HealthCheckEnvironment {
  readonly environment: string;
  readonly wpApiUrl: string | undefined;
  readonly webhookSecret: string | undefined;
  readonly driveHrCompanyId: string | undefined;
  readonly githubRepository: string | undefined;
  readonly githubToken: string | undefined;
  /** Override for the published feed URL; defaults to the repo's job-data branch */
  readonly feedUrl?: string | undefined;
}

/**
 * Tunable thresholds and limits.
 *
 * @since 1.10.3
 */
export interface HealthCheckOptions {
  /** Per-probe timeout in milliseconds */
  readonly probeTimeoutMs: number;
  /** How long a computed report is reused, in milliseconds */
  readonly cacheTtlMs: number;
  /** Last successful scrape older than this (hours) is degraded */
  readonly syncWarnAfterHours: number;
  /** Last successful scrape older than this (hours) is unhealthy */
  readonly syncFailAfterHours: number;
  /** Workflow file of the scheduled scraper */
  readonly scraperWorkflowFile: string;
  /** Branch the scheduled scraper runs on */
  readonly scraperBranch: string;
}

/**
 * Defaults matched to the scraper's 6-hour cron: one missed run (plus slack
 * for GitHub's scheduler delays) is degraded; two missed runs are unhealthy.
 *
 * @since 1.10.3
 */
export const DEFAULT_HEALTH_CHECK_OPTIONS: HealthCheckOptions = {
  probeTimeoutMs: 5000,
  cacheTtlMs: 60_000,
  syncWarnAfterHours: 8,
  syncFailAfterHours: 14,
  scraperWorkflowFile: 'scrape-jobs.yml',
  scraperBranch: 'main',
};

/**
 * Injected collaborators.
 *
 * @since 1.10.3
 */
export interface HealthCheckDependencies {
  readonly fetch: FetchLike;
  readonly now: () => number;
  readonly getEnvironment: () => HealthCheckEnvironment;
}

/** Branch the scraper publishes the signed feed to */
const FEED_BRANCH = 'job-data';

/** Minimum length enforced for the HMAC webhook secret */
const MIN_WEBHOOK_SECRET_LENGTH = 32;
const MS_PER_HOUR = 3_600_000;
const USER_AGENT = 'DriveHR-HealthCheck/3.0';

/**
 * Check that required configuration is present and well-formed.
 *
 * Critical: without it no sync can succeed. Reports which variables are
 * wrong by name only, never their values.
 *
 * @param env - Configuration snapshot
 * @param now - Clock used to time the check
 * @returns Check result named `configuration`
 * @example
 * ```typescript
 * const result = checkConfiguration(env, Date.now);
 * ```
 * @since 1.10.3
 */
export function checkConfiguration(env: HealthCheckEnvironment, now: () => number): CheckResult {
  const start = now();
  const problems: string[] = [];

  if (!env.wpApiUrl) {
    problems.push('WP_API_URL missing');
  } else if (!URL.canParse(env.wpApiUrl)) {
    problems.push('WP_API_URL invalid');
  }
  if ((env.webhookSecret ?? '').length < MIN_WEBHOOK_SECRET_LENGTH) {
    problems.push('WEBHOOK_SECRET missing or too short');
  }
  if (!env.driveHrCompanyId) problems.push('DRIVEHR_COMPANY_ID missing');

  const base = { name: 'configuration', critical: true, responseTime: now() - start };
  return problems.length > 0
    ? { ...base, status: 'unhealthy', error: `Configuration errors: ${problems.join(', ')}` }
    : { ...base, status: 'healthy' };
}

/** Subset of the GitHub "list workflow runs" response the freshness check reads */
interface WorkflowRunsResponse {
  readonly workflow_runs?: ReadonlyArray<{
    readonly status?: string;
    readonly conclusion?: string | null;
    readonly updated_at?: string;
  }>;
}

/**
 * Type guard for the GitHub workflow runs response.
 *
 * @param value - Parsed JSON body
 * @returns True when the value has the expected shape
 * @since 1.10.3
 */
function isWorkflowRunsResponse(value: unknown): value is WorkflowRunsResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    (!('workflow_runs' in value) || Array.isArray((value as WorkflowRunsResponse).workflow_runs))
  );
}

/** Outcome of reading the scraper's recent runs from GitHub */
type ScraperRunsLookup =
  | { readonly ok: true; readonly runs: NonNullable<WorkflowRunsResponse['workflow_runs']> }
  | { readonly ok: false; readonly error: string };

/**
 * Fetch the scraper's recent runs on the configured branch.
 *
 * @param repository - `owner/repo`
 * @param token - Optional GitHub token (raises the API rate limit)
 * @param fetchImpl - Injected fetch
 * @param options - Workflow file, branch and timeout
 * @returns The runs, or a generic error message
 * @since 1.10.3
 */
async function fetchScraperRuns(
  repository: string,
  token: string | undefined,
  fetchImpl: FetchLike,
  options: HealthCheckOptions
): Promise<ScraperRunsLookup> {
  const url =
    `https://api.github.com/repos/${repository}/actions/workflows/` +
    `${encodeURIComponent(options.scraperWorkflowFile)}/runs` +
    `?branch=${encodeURIComponent(options.scraperBranch)}&exclude_pull_requests=true&per_page=20`;
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': USER_AGENT,
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  try {
    const response = await fetchImpl(url, {
      headers,
      signal: AbortSignal.timeout(options.probeTimeoutMs),
    });
    if (!response.ok) {
      return { ok: false, error: `GitHub API returned HTTP ${response.status}` };
    }
    const body: unknown = await response.json();
    return { ok: true, runs: isWorkflowRunsResponse(body) ? (body.workflow_runs ?? []) : [] };
  } catch {
    return { ok: false, error: 'GitHub API unreachable' };
  }
}

/**
 * Grade an age against the freshness thresholds.
 *
 * Shared by the scraper-run and feed checks so both use one definition of
 * "stale" (DRY).
 *
 * @param ageHours - Age in hours
 * @param message - Error message to report when stale
 * @param options - Warn and fail thresholds
 * @returns A degraded/unhealthy grade, or undefined when fresh
 * @since 1.10.5
 */
function gradeAge(
  ageHours: number,
  message: string,
  options: Pick<HealthCheckOptions, 'syncWarnAfterHours' | 'syncFailAfterHours'>
): Pick<CheckResult, 'status' | 'error'> | undefined {
  if (ageHours > options.syncFailAfterHours) return { status: 'unhealthy', error: message };
  if (ageHours > options.syncWarnAfterHours) return { status: 'degraded', error: message };
  return undefined;
}

/**
 * Grade the scraper's recent runs (newest first) against the thresholds.
 *
 * Pure function: unhealthy when there is no success or the newest success is
 * older than the failure threshold; degraded when it is older than the
 * warning threshold or the most recent completed run did not succeed;
 * healthy otherwise.
 *
 * @param runs - Recent runs, newest first
 * @param nowMs - Current time in epoch milliseconds
 * @param options - Freshness thresholds
 * @returns Status, optional error and non-sensitive details
 * @example
 * ```typescript
 * gradeSyncFreshness(runs, Date.now(), DEFAULT_HEALTH_CHECK_OPTIONS).status;
 * ```
 * @since 1.10.3
 */
export function gradeSyncFreshness(
  runs: NonNullable<WorkflowRunsResponse['workflow_runs']>,
  nowMs: number,
  options: Pick<HealthCheckOptions, 'syncWarnAfterHours' | 'syncFailAfterHours'>
): Pick<CheckResult, 'status' | 'error' | 'details'> {
  const latestConclusion = runs.find(run => run.status === 'completed')?.conclusion ?? null;
  const lastSuccessAt = runs.find(run => run.conclusion === 'success')?.updated_at;
  const lastSuccessMs = lastSuccessAt ? Date.parse(lastSuccessAt) : NaN;

  if (Number.isNaN(lastSuccessMs)) {
    return {
      status: 'unhealthy',
      error: 'No successful scraper run found',
      details: { latest_conclusion: latestConclusion },
    };
  }

  const ageHours = Math.round(((nowMs - lastSuccessMs) / MS_PER_HOUR) * 10) / 10;
  const details = {
    last_success_at: new Date(lastSuccessMs).toISOString(),
    age_hours: ageHours,
    latest_conclusion: latestConclusion,
  };
  const stale = gradeAge(ageHours, `Last successful sync was ${ageHours}h ago`, options);
  if (stale) return { ...stale, details };
  if (latestConclusion !== 'success' && latestConclusion !== null) {
    return {
      status: 'degraded',
      error: `Most recent scraper run concluded: ${latestConclusion}`,
      details,
    };
  }
  return { status: 'healthy', details };
}

/**
 * Check that the scheduled scraper has succeeded recently.
 *
 * Critical: this is the end-to-end signal that jobs are reaching the site.
 * Reads the scraper's recent runs on the main branch from the GitHub API and
 * grades them with {@link gradeSyncFreshness}. When the API cannot be
 * queried the result is degraded ("cannot verify") rather than unhealthy,
 * because that is a monitoring gap, not proof the sync is broken.
 *
 * @param env - Configuration snapshot (repository and token)
 * @param deps - Injected fetch and clock
 * @param options - Thresholds, workflow file and timeout
 * @returns Check result named `sync_freshness`
 * @example
 * ```typescript
 * const result = await checkSyncFreshness(env, deps, DEFAULT_HEALTH_CHECK_OPTIONS);
 * ```
 * @since 1.10.3
 */
export async function checkSyncFreshness(
  env: HealthCheckEnvironment,
  deps: Pick<HealthCheckDependencies, 'fetch' | 'now'>,
  options: HealthCheckOptions
): Promise<CheckResult> {
  const start = deps.now();
  const base = { name: 'sync_freshness', critical: true } as const;

  if (!env.githubRepository || !/^[\w.-]+\/[\w.-]+$/.test(env.githubRepository)) {
    return {
      ...base,
      status: 'degraded',
      responseTime: deps.now() - start,
      error: 'Cannot verify sync: GITHUB_REPOSITORY not configured',
    };
  }

  const lookup = await fetchScraperRuns(env.githubRepository, env.githubToken, deps.fetch, options);
  if (!lookup.ok) {
    return {
      ...base,
      status: 'degraded',
      responseTime: deps.now() - start,
      error: `Cannot verify sync: ${lookup.error}`,
    };
  }

  return {
    ...base,
    ...gradeSyncFreshness(lookup.runs, deps.now(), options),
    responseTime: deps.now() - start,
  };
}

/**
 * Resolve the URL of the published feed.
 *
 * @param env - Configuration snapshot
 * @returns Feed URL, or undefined when it cannot be derived
 * @since 1.10.5
 */
function resolveFeedUrl(env: HealthCheckEnvironment): string | undefined {
  if (env.feedUrl && URL.canParse(env.feedUrl)) return env.feedUrl;
  if (!env.githubRepository || !/^[\w.-]+\/[\w.-]+$/.test(env.githubRepository)) return undefined;
  return `https://raw.githubusercontent.com/${env.githubRepository}/${FEED_BRANCH}/${FEED_FILE_NAME}`;
}

/**
 * Fetch a text resource without caches, with a timeout.
 *
 * @param url - URL to fetch (never echoed)
 * @param deps - Injected fetch
 * @param timeoutMs - Request timeout
 * @returns Body text, or the HTTP status when not OK
 * @since 1.10.5
 */
async function fetchText(
  url: string,
  deps: Pick<HealthCheckDependencies, 'fetch'>,
  timeoutMs: number
): Promise<{ ok: true; text: string } | { ok: false; status: number }> {
  const response = await deps.fetch(url, {
    method: 'GET',
    headers: { 'User-Agent': USER_AGENT, 'Cache-Control': 'no-cache' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    await response.body?.cancel();
    return { ok: false, status: response.status };
  }
  return { ok: true, text: await response.text() };
}

/**
 * Check that the signed feed WordPress pulls is published, valid and fresh.
 *
 * Critical: in pull mode this file is how jobs reach the site. It is
 * verified exactly as the plugin verifies it (HMAC over the exact bytes,
 * then shape and timestamp), so a feed WordPress would reject is reported
 * as unhealthy. A missing feed or an unreachable host is degraded:
 * a monitoring gap, not proof of an outage.
 *
 * @param env - Configuration snapshot (repository, secret, optional URL)
 * @param deps - Injected fetch and clock
 * @param options - Thresholds and timeout
 * @returns Check result named `feed_freshness`
 * @example
 * ```typescript
 * const result = await checkFeedFreshness(env, deps, DEFAULT_HEALTH_CHECK_OPTIONS);
 * ```
 * @since 1.10.5
 */
export async function checkFeedFreshness(
  env: HealthCheckEnvironment,
  deps: Pick<HealthCheckDependencies, 'fetch' | 'now'>,
  options: HealthCheckOptions
): Promise<CheckResult> {
  const start = deps.now();
  const base = { name: 'feed_freshness', critical: true } as const;
  const finish = (result: Pick<CheckResult, 'status' | 'error' | 'details'>): CheckResult => ({
    ...base,
    ...result,
    responseTime: deps.now() - start,
  });

  const feedUrl = resolveFeedUrl(env);
  if (!feedUrl || !env.webhookSecret) {
    return finish({ status: 'degraded', error: 'Cannot verify feed: not configured' });
  }

  let feed: Awaited<ReturnType<typeof fetchText>>;
  let signature: Awaited<ReturnType<typeof fetchText>>;
  try {
    [feed, signature] = await Promise.all([
      fetchText(feedUrl, deps, options.probeTimeoutMs),
      fetchText(`${feedUrl}${SIGNATURE_SUFFIX}`, deps, options.probeTimeoutMs),
    ]);
  } catch {
    return finish({ status: 'degraded', error: 'Cannot verify feed: unreachable or timed out' });
  }
  if (!feed.ok || !signature.ok) {
    const status = feed.ok ? (signature.ok ? 0 : signature.status) : feed.status;
    return finish({ status: 'degraded', error: `Feed not available (HTTP ${status})` });
  }

  const verification = verifySignedFeed(feed.text, signature.text, env.webhookSecret);
  if (!verification.valid) {
    return finish({
      status: 'unhealthy',
      error: `Feed would be rejected by WordPress: ${verification.reason}`,
    });
  }

  const ageHours = Math.round(((deps.now() - verification.timestampMs) / MS_PER_HOUR) * 10) / 10;
  const details = {
    published_at: new Date(verification.timestampMs).toISOString(),
    age_hours: ageHours,
    job_count: verification.payload.jobs.length,
  };
  const stale = gradeAge(ageHours, `Feed was last published ${ageHours}h ago`, options);
  return finish(stale ? { ...stale, details } : { status: 'healthy', details });
}

/**
 * Probe a URL and grade the HTTP status it answers with.
 *
 * Shared by the non-critical reachability checks (DRY). Uses a single
 * request with a timeout and no retries, and never includes the URL in the
 * result.
 *
 * @param name - Check identifier
 * @param url - URL to request (never echoed)
 * @param isExpected - Predicate for a healthy status code
 * @param expectation - Human-readable description of the expected status
 * @param deps - Injected fetch and clock
 * @param timeoutMs - Request timeout
 * @returns Non-critical check result
 * @since 1.10.3
 */
async function probeEndpoint(
  name: string,
  url: string,
  isExpected: (status: number) => boolean,
  expectation: string,
  deps: Pick<HealthCheckDependencies, 'fetch' | 'now'>,
  timeoutMs: number
): Promise<CheckResult> {
  const start = deps.now();
  const base = { name, critical: false } as const;
  try {
    const response = await deps.fetch(url, {
      method: 'GET',
      headers: { 'User-Agent': USER_AGENT },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    // The body is not needed; release the connection promptly.
    await response.body?.cancel();
    const result = {
      ...base,
      responseTime: deps.now() - start,
      details: { status_code: response.status },
    };
    return isExpected(response.status)
      ? { ...result, status: 'healthy' }
      : {
          ...result,
          status: 'degraded',
          error: `Expected ${expectation}, got HTTP ${response.status}`,
        };
  } catch {
    return {
      ...base,
      status: 'degraded',
      responseTime: deps.now() - start,
      error: 'Unreachable or timed out',
    };
  }
}

/**
 * Check that the WordPress webhook handler is reachable and active.
 *
 * Non-critical. A plain GET is answered by the plugin with 405 (Method Not
 * Allowed), which proves the site is up, WordPress routes the request and
 * the plugin is active, without sending a signed request.
 *
 * @param env - Configuration snapshot
 * @param deps - Injected fetch and clock
 * @param options - Probe timeout
 * @returns Check result named `wordpress_endpoint`
 * @since 1.10.3
 */
export async function checkWordPressEndpoint(
  env: HealthCheckEnvironment,
  deps: Pick<HealthCheckDependencies, 'fetch' | 'now'>,
  options: HealthCheckOptions
): Promise<CheckResult> {
  if (!env.wpApiUrl || !URL.canParse(env.wpApiUrl)) {
    return {
      name: 'wordpress_endpoint',
      status: 'degraded',
      critical: false,
      responseTime: 0,
      error: 'Not configured',
    };
  }
  return probeEndpoint(
    'wordpress_endpoint',
    env.wpApiUrl,
    status => status === 405,
    'HTTP 405 from the webhook handler',
    deps,
    options.probeTimeoutMs
  );
}

/**
 * Check that the DriveHR careers page the scraper reads is reachable.
 *
 * Non-critical: the scraper's own success is the authoritative signal; this
 * helps tell a DriveHR outage apart from a pipeline problem.
 *
 * @param env - Configuration snapshot
 * @param deps - Injected fetch and clock
 * @param options - Probe timeout
 * @returns Check result named `drivehr_careers_page`
 * @since 1.10.3
 */
export async function checkDriveHrCareersPage(
  env: HealthCheckEnvironment,
  deps: Pick<HealthCheckDependencies, 'fetch' | 'now'>,
  options: HealthCheckOptions
): Promise<CheckResult> {
  if (!env.driveHrCompanyId) {
    return {
      name: 'drivehr_careers_page',
      status: 'degraded',
      critical: false,
      responseTime: 0,
      error: 'Not configured',
    };
  }
  const url = `https://drivehris.app/careers/${encodeURIComponent(env.driveHrCompanyId)}/list`;
  return probeEndpoint(
    'drivehr_careers_page',
    url,
    status => status >= 200 && status < 300,
    'a 2xx response',
    deps,
    options.probeTimeoutMs
  );
}

/**
 * Derive the overall status from individual checks.
 *
 * Unhealthy when any critical check is unhealthy; degraded when any check
 * is not healthy; otherwise healthy. A non-critical check can never make the
 * system unhealthy.
 *
 * @param checks - Individual check results
 * @returns Overall status
 * @example
 * ```typescript
 * aggregateStatus([{ ...configOk }, { ...wpDegraded }]); // 'degraded'
 * ```
 * @since 1.10.3
 */
export function aggregateStatus(checks: readonly CheckResult[]): HealthStatus {
  if (checks.some(check => check.critical && check.status === 'unhealthy')) return 'unhealthy';
  if (checks.some(check => check.status !== 'healthy')) return 'degraded';
  return 'healthy';
}

/**
 * Runs all checks and caches the report.
 *
 * One instance is kept per warm function instance; the cache bounds how
 * often external services are contacted no matter how often the endpoint is
 * called. Concurrent callers during a refresh share one in-flight run.
 *
 * @example
 * ```typescript
 * const service = new HealthCheckService({ fetch, now: Date.now, getEnvironment });
 * const report = await service.getReport();
 * ```
 * @since 1.10.3
 */
export class HealthCheckService {
  private cached: { report: HealthReport; expiresAt: number } | undefined;
  private inFlight: Promise<HealthReport> | undefined;

  /**
   * @param deps - Injected fetch, clock and environment reader
   * @param options - Thresholds and limits (defaults match the 6-hour cron)
   * @since 1.10.3
   */
  constructor(
    private readonly deps: HealthCheckDependencies,
    private readonly options: HealthCheckOptions = DEFAULT_HEALTH_CHECK_OPTIONS
  ) {}

  /**
   * Return the current health report, from cache when still fresh.
   *
   * @returns Aggregated health report
   * @since 1.10.3
   */
  async getReport(): Promise<HealthReport> {
    if (this.cached && this.deps.now() < this.cached.expiresAt) return this.cached.report;
    this.inFlight ??= this.computeReport().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  /**
   * Run every check in parallel and build a fresh report.
   *
   * @returns Aggregated health report
   * @since 1.10.3
   */
  private async computeReport(): Promise<HealthReport> {
    const env = this.deps.getEnvironment();
    const services = await Promise.all([
      Promise.resolve(checkConfiguration(env, this.deps.now)),
      checkSyncFreshness(env, this.deps, this.options),
      checkFeedFreshness(env, this.deps, this.options),
      checkWordPressEndpoint(env, this.deps, this.options),
      checkDriveHrCareersPage(env, this.deps, this.options),
    ]);
    const report: HealthReport = {
      status: aggregateStatus(services),
      timestamp: new Date(this.deps.now()).toISOString(),
      environment: env.environment,
      services,
      summary: {
        total_services: services.length,
        healthy_services: services.filter(s => s.status === 'healthy').length,
        degraded_services: services.filter(s => s.status === 'degraded').length,
        unhealthy_services: services.filter(s => s.status === 'unhealthy').length,
      },
    };
    this.cached = { report, expiresAt: this.deps.now() + this.options.cacheTtlMs };
    return report;
  }
}

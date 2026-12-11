import { getRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { coerceSecretRef } from "openclaw/plugin-sdk/secret-input";
import type {
  FusionEvidenceRow,
  FusionEvidenceTable,
  FusionMergedResult,
  FusionRankingMeta,
  FusionScoreBreakdown,
  FusionSearchPayload,
  ProviderAnswerDigest,
  ProviderRunResult,
  ProviderSelectionRequest,
  ResolvedProvider,
  RuntimeWebSearchProvider,
  SearchFusionConfig,
  SearchFusionProviderConfig,
  SearchFusionRetryConfig,
  SearchResultFlag,
  SearchRuntime,
  SourceTierMode,
} from "./types.js";
import { discoverProviders, resolveSelectedProviders } from "./provider-discovery.js";
import { KNOWN_PROVIDERS } from "./provider-catalog.js";
import {
  DEFAULT_MAX_ANSWER_LENGTH,
  MAX_ANSWER_LENGTH_LIMIT,
  normalizeProviderPayload,
} from "./result-normalizer.js";
import {
  compareSourceTierDesc,
  coerceSourceTierMode,
  pageFlagTierCap,
  pickHigherSourceTier,
  pickLowerSourceTier,
  sourceTierMergedAdjustment,
} from "./source-tier.js";
import { canonicalizeUrl, sanitizeErrorText } from "./text.js";

const DEFAULT_COUNT_PER_PROVIDER = 5;
const DEFAULT_MAX_MERGED_RESULTS = 10;
const DEFAULT_PROVIDER_TIMEOUT_MS = 15000;
const DEFAULT_TOTAL_TIMEOUT_MS = 30000;
const DEFAULT_MAX_SNIPPET_LENGTH = 500;
const DEFAULT_RETRY_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_BACKOFF_MS = 750;
const DEFAULT_RETRY_BACKOFF_MULTIPLIER = 2;
const DEFAULT_RETRY_MAX_BACKOFF_MS = 5000;
const DEFAULT_PROVIDER_WEIGHT = 1;
const MIN_PROVIDER_WEIGHT = 0.1;
const MAX_PROVIDER_WEIGHT = 5;
const SEARCH_FUSION_PROVIDER_ID = "search-fusion";
const MERGED_RANKING_STRATEGY = "merged-score-v1" as const;
/**
 * Score added for each additional provider that independently returned a
 * page. Sized so that one extra provider outweighs a few rank positions
 * (each rank step costs about 0.12 in variant score plus rank bonus): an
 * independent second engine agreeing is stronger evidence than one engine's
 * ordering among its own top five.
 */
const CORROBORATION_BONUS_PER_PROVIDER = 0.3;
const MERGED_SORT_ORDER = ["score:desc", "bestRank:asc", "providerCount:desc", "title:asc"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// OpenClaw's own SecretRef parser, so every source the host supports is recognised.
function isSecretRefLike(value: unknown): boolean {
  return coerceSecretRef(value) !== null;
}

function cloneConfigForCredentialInjection(config: unknown): unknown {
  if (!isRecord(config)) {
    return config;
  }
  return structuredClone(config);
}

function readConfigPath(config: unknown, path: readonly string[]): unknown {
  let current = config;
  for (const segment of path) {
    if (!isRecord(current)) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

function writeConfigPath(config: unknown, path: readonly string[], value: string): void {
  let current = config;
  for (const segment of path.slice(0, -1)) {
    if (!isRecord(current)) {
      throw new Error(`Unable to inject resolved credential at ${path.join(".")}.`);
    }
    current = current[segment];
  }
  if (!isRecord(current)) {
    throw new Error(`Unable to inject resolved credential at ${path.join(".")}.`);
  }
  current[path.at(-1)!] = value;
}

function resolveSearchConfig(config: unknown): Record<string, unknown> | undefined {
  const tools = isRecord(config) ? config.tools : undefined;
  const web = isRecord(tools) ? tools.web : undefined;
  const search = isRecord(web) ? web.search : undefined;
  return isRecord(search) ? search : undefined;
}

function applySearchConfigContext(
  config: unknown,
  searchConfig: Record<string, unknown> | undefined,
): unknown {
  if (!searchConfig || !isRecord(config)) return config;
  if (resolveSearchConfig(config) === searchConfig) return config;
  const tools = isRecord(config.tools) ? config.tools : {};
  const web = isRecord(tools.web) ? tools.web : {};
  return {
    ...config,
    tools: {
      ...tools,
      web: {
        ...web,
        search: searchConfig,
      },
    },
  };
}

/** Prefer the async listing (OpenClaw 2026.10+); the sync one is removed in January 2027. */
export async function listRuntimeWebSearchProviders(
  runtime: SearchRuntime,
  config: unknown,
): Promise<RuntimeWebSearchProvider[]> {
  const { webSearch } = runtime;
  return webSearch.listProvidersAsync
    ? await webSearch.listProvidersAsync({ config })
    : webSearch.listProviders({ config });
}

async function resolveRuntimeSourceConfig(fallback: unknown): Promise<unknown> {
  try {
    const runtimeConfig = await import("openclaw/plugin-sdk/runtime-config-snapshot");
    const getSourceSnapshot = (runtimeConfig as {
      getRuntimeConfigSourceSnapshot?: () => unknown;
    }).getRuntimeConfigSourceSnapshot;
    if (typeof getSourceSnapshot === "function") {
      return getSourceSnapshot() ?? fallback;
    }
  } catch {
    // Older OpenClaw SDKs do not expose source snapshots to plugins.
  }
  return fallback;
}

async function resolveSecretRefValue(params: {
  config: unknown;
  value: unknown;
  path: string;
}): Promise<string> {
  const { resolveConfiguredSecretInputString } = await import("openclaw/plugin-sdk/secret-input-runtime");
  const resolved = await resolveConfiguredSecretInputString({
    config: params.config as never,
    env: process.env,
    value: params.value,
    path: params.path,
    unresolvedReasonStyle: "detailed",
  });
  if (!resolved.value) {
    throw new Error(resolved.unresolvedRefReason ?? `${params.path} SecretRef is unresolved.`);
  }
  return resolved.value;
}

async function resolveCatalogCredentialPath(params: {
  runtimeConfig: unknown;
  sourceConfig: unknown;
  path: readonly string[];
}): Promise<{ matched: boolean; config: unknown }> {
  const credentialPath = params.path.join(".");
  for (const config of [params.runtimeConfig, params.sourceConfig]) {
    const configuredCredential = readConfigPath(config, params.path);
    if (isSecretRefLike(configuredCredential)) {
      const clonedConfig = cloneConfigForCredentialInjection(config);
      const resolvedValue = await resolveSecretRefValue({
        config: params.sourceConfig,
        value: configuredCredential,
        path: credentialPath,
      });
      writeConfigPath(clonedConfig, params.path, resolvedValue);
      return { matched: true, config: clonedConfig };
    }
    if (configuredCredential !== undefined) {
      return { matched: true, config };
    }
  }
  return { matched: false, config: params.runtimeConfig };
}

async function resolveCatalogDelegatedRuntimeConfig(params: {
  provider: ResolvedProvider;
  runtimeConfig: unknown;
  sourceConfig: unknown;
}): Promise<unknown> {
  const catalogProvider = KNOWN_PROVIDERS.find((entry) => entry.id === params.provider.id);
  if (!catalogProvider) {
    return params.runtimeConfig;
  }

  const pluginCredential = await resolveCatalogCredentialPath({
    runtimeConfig: params.runtimeConfig,
    sourceConfig: params.sourceConfig,
    path: ["plugins", "entries", catalogProvider.pluginId, "config", "webSearch", "apiKey"],
  });
  if (pluginCredential.matched) {
    return pluginCredential.config;
  }

  const scopedCredential = await resolveCatalogCredentialPath({
    runtimeConfig: params.runtimeConfig,
    sourceConfig: params.sourceConfig,
    path: ["tools", "web", "search", params.provider.id, "apiKey"],
  });
  return scopedCredential.config;
}

async function resolveDelegatedRuntimeConfig(params: {
  provider: ResolvedProvider;
  runtimeProviders: RuntimeWebSearchProvider[];
  runtimeConfig: unknown;
  sourceConfig: unknown;
}): Promise<unknown> {
  const runtimeProvider = params.runtimeProviders.find((entry) => entry.id === params.provider.id);
  if (!runtimeProvider) {
    return resolveCatalogDelegatedRuntimeConfig(params);
  }
  if (runtimeProvider.requiresCredential === false) {
    return params.runtimeConfig;
  }

  const configuredCredential = runtimeProvider.getConfiguredCredentialValue?.(params.runtimeConfig);
  const sourceConfiguredCredential = runtimeProvider.getConfiguredCredentialValue?.(params.sourceConfig);
  if (
    isSecretRefLike(configuredCredential) &&
    runtimeProvider.setConfiguredCredentialValue
  ) {
    const clonedConfig = cloneConfigForCredentialInjection(params.runtimeConfig);
    const resolvedValue = await resolveSecretRefValue({
      config: params.sourceConfig,
      value: configuredCredential,
      path: runtimeProvider.credentialPath ?? `plugins.entries.${params.provider.id}.config.webSearch.apiKey`,
    });
    runtimeProvider.setConfiguredCredentialValue(clonedConfig, resolvedValue);
    return clonedConfig;
  }
  if (configuredCredential !== undefined) {
    return params.runtimeConfig;
  }
  if (
    isSecretRefLike(sourceConfiguredCredential) &&
    runtimeProvider.setConfiguredCredentialValue
  ) {
    const clonedConfig = cloneConfigForCredentialInjection(params.sourceConfig);
    const resolvedValue = await resolveSecretRefValue({
      config: params.sourceConfig,
      value: sourceConfiguredCredential,
      path: runtimeProvider.credentialPath ?? `plugins.entries.${params.provider.id}.config.webSearch.apiKey`,
    });
    runtimeProvider.setConfiguredCredentialValue(clonedConfig, resolvedValue);
    return clonedConfig;
  }
  if (sourceConfiguredCredential !== undefined) {
    return params.sourceConfig;
  }

  const searchConfig = resolveSearchConfig(params.runtimeConfig);
  const searchCredential = runtimeProvider.getCredentialValue?.(searchConfig);
  const sourceSearchConfig = resolveSearchConfig(params.sourceConfig);
  const sourceSearchCredential = runtimeProvider.getCredentialValue?.(sourceSearchConfig);
  if (isSecretRefLike(searchCredential) && runtimeProvider.setCredentialValue) {
    const clonedConfig = cloneConfigForCredentialInjection(params.runtimeConfig);
    const clonedSearchConfig = resolveSearchConfig(clonedConfig);
    if (!clonedSearchConfig) {
      return params.runtimeConfig;
    }
    const resolvedValue = await resolveSecretRefValue({
      config: params.sourceConfig,
      value: searchCredential,
      path: runtimeProvider.credentialPath ?? `tools.web.search.${params.provider.id}.apiKey`,
    });
    runtimeProvider.setCredentialValue(clonedSearchConfig, resolvedValue);
    return clonedConfig;
  }
  if (searchCredential !== undefined) {
    return params.runtimeConfig;
  }
  if (isSecretRefLike(sourceSearchCredential) && runtimeProvider.setCredentialValue) {
    const clonedConfig = cloneConfigForCredentialInjection(params.sourceConfig);
    const clonedSearchConfig = resolveSearchConfig(clonedConfig);
    if (!clonedSearchConfig) {
      return params.sourceConfig;
    }
    const resolvedValue = await resolveSecretRefValue({
      config: params.sourceConfig,
      value: sourceSearchCredential,
      path: runtimeProvider.credentialPath ?? `tools.web.search.${params.provider.id}.apiKey`,
    });
    runtimeProvider.setCredentialValue(clonedSearchConfig, resolvedValue);
    return clonedConfig;
  }
  if (sourceSearchCredential !== undefined) {
    return params.sourceConfig;
  }

  return params.runtimeConfig;
}

const EVIDENCE_TABLE_COLUMNS: ReadonlyArray<FusionEvidenceTable["columns"][number]> = [
  {
    key: "rank",
    label: "Rank",
    description: "Merged ordering position after dedupe and score computation.",
  },
  {
    key: "title",
    label: "Title",
    description: "Best available title for the merged URL.",
  },
  {
    key: "url",
    label: "URL",
    description: "Display URL for the merged hit.",
  },
  {
    key: "providers",
    label: "Providers",
    description: "Provider ids that independently surfaced this URL.",
  },
  {
    key: "providerCount",
    label: "Provider Count",
    description: "How many providers corroborated this URL.",
  },
  {
    key: "bestRank",
    label: "Best Rank",
    description: "Best raw rank observed across providers.",
  },
  {
    key: "score",
    label: "Merged Score",
    description: "Final broker score used for merged ordering.",
  },
  {
    key: "answerCitationCount",
    label: "Answer Citations",
    description: "How many answer-style provider citations referenced this URL.",
  },
  {
    key: "flags",
    label: "Flags",
    description: "Deterministic flags inferred during normalization and merge.",
  },
];

type ResolvedRetryConfig = {
  maxAttempts: number;
  backoffMs: number;
  backoffMultiplier: number;
  maxBackoffMs: number;
};

type ResolvedProviderConfig = {
  count: number;
  timeoutMs: number;
  retry: ResolvedRetryConfig;
  weight: number;
};

class DeadlineExceededError extends Error {
  override name = "DeadlineExceededError";

  constructor() {
    super("deadline exceeded");
  }
}

class ProviderTimeoutError extends Error {
  override name = "ProviderTimeoutError";

  constructor(providerId: string, timeoutMs: number) {
    super(`Provider ${providerId} timed out after ${timeoutMs}ms`);
  }
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const error = new Error(typeof reason === "string" && reason ? reason : "Search aborted");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw createAbortError(signal.reason);
  }
}

function relayAbort(source: AbortSignal | undefined, target: AbortController): () => void {
  if (!source) return () => {};
  const abort = () => target.abort(createAbortError(source.reason));
  if (source.aborted) {
    abort();
    return () => {};
  }
  source.addEventListener("abort", abort, { once: true });
  return () => source.removeEventListener("abort", abort);
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(createAbortError(signal.reason));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(createAbortError(signal.reason));
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) {
    throwIfAborted(signal);
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal.reason));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

type ProviderRunTaskRejection = {
  error: unknown;
  tookMs: number;
};

function asConfig(pluginConfig: unknown): SearchFusionConfig {
  return pluginConfig && typeof pluginConfig === "object" && !Array.isArray(pluginConfig)
    ? (pluginConfig as SearchFusionConfig)
    : {};
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function roundScore(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function applyProviderWeight(score: number, weight: number): number {
  return Math.max(0.01, roundScore(score * weight));
}

function resolveProviderConfig(
  config: SearchFusionConfig,
  providerId: string,
): SearchFusionProviderConfig {
  return config.providerConfig?.[providerId] ?? {};
}

function resolveRetryConfig(config: SearchFusionConfig, providerId: string): ResolvedRetryConfig {
  const globalRetry = config.retry ?? {};
  const legacyProviderRetry = config.providerRetries?.[providerId] ?? {};
  const providerRetry = resolveProviderConfig(config, providerId).retry ?? {};
  const merged: SearchFusionRetryConfig = {
    ...globalRetry,
    ...legacyProviderRetry,
    ...providerRetry,
  };

  return {
    maxAttempts: clamp(merged.maxAttempts ?? DEFAULT_RETRY_MAX_ATTEMPTS, 1, 10),
    backoffMs: clamp(merged.backoffMs ?? DEFAULT_RETRY_BACKOFF_MS, 0, 30000),
    backoffMultiplier: clamp(merged.backoffMultiplier ?? DEFAULT_RETRY_BACKOFF_MULTIPLIER, 1, 10),
    maxBackoffMs: clamp(merged.maxBackoffMs ?? DEFAULT_RETRY_MAX_BACKOFF_MS, 0, 120000),
  };
}

function resolveRuntimeProviderConfig(
  request: ProviderSelectionRequest,
  config: SearchFusionConfig,
  providerId: string,
): ResolvedProviderConfig {
  const providerConfig = resolveProviderConfig(config, providerId);

  return {
    count: clamp(
      request.count ?? providerConfig.count ?? config.countPerProvider ?? DEFAULT_COUNT_PER_PROVIDER,
      1,
      10,
    ),
    timeoutMs: clamp(
      providerConfig.timeoutMs ?? config.providerTimeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS,
      1000,
      120000,
    ),
    retry: resolveRetryConfig(config, providerId),
    weight: clamp(providerConfig.weight ?? DEFAULT_PROVIDER_WEIGHT, MIN_PROVIDER_WEIGHT, MAX_PROVIDER_WEIGHT),
  };
}

function buildProviderArgs(
  request: ProviderSelectionRequest,
  config: SearchFusionConfig,
  providerId: string,
): Record<string, unknown> {
  const providerConfig = resolveRuntimeProviderConfig(request, config, providerId);

  return {
    query: request.query,
    count: providerConfig.count,
    country: request.country,
    language: request.language,
    freshness: request.freshness,
    date_after: request.date_after,
    date_before: request.date_before,
    search_lang: request.search_lang,
    ui_lang: request.ui_lang,
  };
}

async function runProviderAttempt<T>(params: {
  providerId: string;
  timeoutMs: number;
  parentSignal: AbortSignal;
  execute: (signal: AbortSignal) => Promise<T>;
}): Promise<T> {
  const controller = new AbortController();
  const removeParentRelay = relayAbort(params.parentSignal, controller);
  const timer = setTimeout(
    () => controller.abort(new ProviderTimeoutError(params.providerId, params.timeoutMs)),
    params.timeoutMs,
  );
  try {
    throwIfAborted(controller.signal);
    return await raceWithSignal(params.execute(controller.signal), controller.signal);
  } finally {
    clearTimeout(timer);
    removeParentRelay();
  }
}

/** Provider error text is untrusted: redact credentials and boundary lookalikes. */
function asErrorMessage(error: unknown): string {
  return sanitizeErrorText(rawErrorMessage(error));
}

function rawErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }

  if (typeof error === "string" && error.length > 0) {
    return error;
  }

  if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof (error as { message?: unknown }).message === "string" &&
    (error as { message: string }).message.length > 0
  ) {
    return (error as { message: string }).message;
  }

  try {
    const rendered = String(error);
    if (rendered.length > 0 && rendered !== "[object Object]") {
      return rendered;
    }
  } catch {
    // Ignore stringify errors and fall back to a generic message.
  }

  return "Unknown error";
}

function isProviderRunTaskRejection(value: unknown): value is ProviderRunTaskRejection {
  return (
    value !== null &&
    typeof value === "object" &&
    "tookMs" in value &&
    typeof (value as { tookMs?: unknown }).tookMs === "number" &&
    "error" in value
  );
}

function asUnhandledProviderFailure(params: {
  provider: ResolvedProvider;
  tookMs: number;
  error: unknown;
}): ProviderRunResult {
  return {
    providerId: params.provider.id,
    label: params.provider.label,
    configured: params.provider.configured,
    ok: false,
    tookMs: Math.max(0, params.tookMs),
    rawCount: 0,
    attempts: 1,
    results: [],
    discardedResults: [],
    retryHistory: [],
    error: asErrorMessage(params.error),
  };
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof DeadlineExceededError ||
    error instanceof ProviderTimeoutError ||
    (error instanceof Error && error.name === "AbortError")
  );
}

/**
 * Matches any of the codes as a standalone number. Digits inside a longer or
 * decimal number ("1400", "1.400") and durations ("400 ms") do not count.
 */
function standaloneStatusCodePattern(codes: readonly string[]): RegExp {
  return new RegExp(
    `(?<!\\w|\\d\\.)(?:${codes.join("|")})(?!\\w|\\.\\d)(?!\\s*(?:ms|s|sec|secs|seconds|milliseconds)\\b)`,
    "i",
  );
}

// Status codes that will not change on a retry of the same request.
const NON_RETRIABLE_STATUS_PATTERN = standaloneStatusCodePattern(["400", "401", "403", "404", "409", "422"]);
const RATE_LIMIT_STATUS_PATTERN = standaloneStatusCodePattern(["429"]);

const NON_RETRIABLE_MESSAGE_PATTERNS: readonly RegExp[] = [
  /unauthorized/i,
  /forbidden/i,
  /invalid api key/i,
  /api key/i,
  /credential/i,
  /unknown provider/i,
  /unsupported/i,
  /bad request/i,
  /not found/i,
];

function isRateLimitMessage(message: string): boolean {
  return (
    RATE_LIMIT_STATUS_PATTERN.test(message) ||
    /rate[\s_-]?limit/i.test(message) ||
    /too many requests/i.test(message)
  );
}

function shouldRetry(error: unknown, errorMessage: string): boolean {
  if (isAbortError(error)) return false;
  // Rate limits heal with time even when the message also names the API key.
  if (isRateLimitMessage(errorMessage)) return true;
  if (NON_RETRIABLE_STATUS_PATTERN.test(errorMessage)) return false;
  return !NON_RETRIABLE_MESSAGE_PATTERNS.some((pattern) => pattern.test(errorMessage));
}

function computeBackoffDelay(policy: ResolvedRetryConfig, attempt: number): number {
  if (policy.backoffMs <= 0) return 0;
  return Math.min(
    policy.maxBackoffMs,
    Math.round(policy.backoffMs * Math.pow(policy.backoffMultiplier, Math.max(0, attempt - 1))),
  );
}

function computeRetryDelay(
  policy: ResolvedRetryConfig,
  attempt: number,
  errorMessage: string,
): number {
  const configured = computeBackoffDelay(policy, attempt);
  return isRateLimitMessage(errorMessage) ? Math.max(2000, configured) : configured;
}

function mergeFlags(...flagLists: Array<readonly SearchResultFlag[]>): SearchResultFlag[] {
  return [...new Set(flagLists.flatMap((flags) => [...flags]))].sort();
}

type MergeCandidate = Omit<FusionMergedResult, "score" | "ranking">;

type ScoredMergeCandidate = MergeCandidate & {
  score: number;
  scoreBreakdown: FusionScoreBreakdown;
};

function mergedFlagPenalty(flags: readonly SearchResultFlag[]): number {
  let penalty = 0;
  if (flags.includes("sponsored")) penalty += 0.65;
  if (flags.includes("redirect-wrapper")) penalty += 0.1;
  if (flags.includes("community")) penalty += 0.08;
  if (flags.includes("video")) penalty += 0.08;
  if (flags.includes("tracking-stripped")) penalty += 0.02;
  return penalty;
}

/**
 * Flags carried by every variant of a merged URL. Delivery flags such as
 * redirect-wrapper and tracking-stripped describe how one provider returned
 * the URL, and that variant's own score already pays for them; they should
 * not penalize copies other providers returned cleanly.
 */
function flagsOnEveryVariant(variants: MergeCandidate["variants"]): SearchResultFlag[] {
  const [first, ...rest] = variants;
  if (!first) return [];
  return first.flags.filter((flag) => rest.every((variant) => variant.flags.includes(flag)));
}

// Content flags describe the page itself: if any provider marks it sponsored,
// a video, or a forum thread, agreement from other providers must not lift it
// past that.
const PAGE_CONTENT_FLAGS: ReadonlySet<SearchResultFlag> = new Set<SearchResultFlag>(["sponsored", "video", "community"]);

function penaltyFlags(entry: MergeCandidate): SearchResultFlag[] {
  return mergeFlags(
    flagsOnEveryVariant(entry.variants),
    entry.flags.filter((flag) => PAGE_CONTENT_FLAGS.has(flag)),
  );
}

function mergedSortOrder(sourceTierMode: SourceTierMode): string[] {
  return sourceTierMode === "off"
    ? [...MERGED_SORT_ORDER]
    : ["score:desc", "bestSourceTier:desc", "bestRank:asc", "providerCount:desc", "title:asc"];
}

function computeMergedScoreBreakdown(
  entry: MergeCandidate,
  sourceTierMode: SourceTierMode,
): FusionScoreBreakdown {
  const bestVariantScore = entry.variants.reduce((max, variant) => Math.max(max, variant.score), 0);
  const corroborationBonus = Math.max(0, entry.providerCount - 1) * CORROBORATION_BONUS_PER_PROVIDER;
  const bestRankBonus = Math.max(0, 0.35 - (entry.bestRank - 1) * 0.04);
  // bestSourceTier is the best of any variant, so one provider that did not
  // flag an ad or a video would otherwise lift the whole merged page; the
  // larger agreement bonus made that enough to reach #1.
  const tierAdjustment = sourceTierMergedAdjustment(
    pickLowerSourceTier(entry.bestSourceTier, pageFlagTierCap(entry.flags)),
    sourceTierMode,
  );
  const flagPenalty = mergedFlagPenalty(penaltyFlags(entry));

  return {
    bestVariantScore,
    corroborationBonus,
    bestRankBonus,
    tierAdjustment,
    flagPenalty,
    finalScore: Math.max(0.01, bestVariantScore + corroborationBonus + bestRankBonus + tierAdjustment - flagPenalty),
  };
}

function compareMergedCandidates(
  a: Pick<FusionMergedResult, "score" | "bestSourceTier" | "bestRank" | "providerCount" | "title">,
  b: Pick<FusionMergedResult, "score" | "bestSourceTier" | "bestRank" | "providerCount" | "title">,
  sourceTierMode: SourceTierMode,
): number {
  if (b.score !== a.score) return b.score - a.score;
  if (sourceTierMode !== "off") {
    const tierDelta = compareSourceTierDesc(a.bestSourceTier, b.bestSourceTier);
    if (tierDelta !== 0) return tierDelta;
  }
  if (a.bestRank !== b.bestRank) return a.bestRank - b.bestRank;
  if (b.providerCount !== a.providerCount) return b.providerCount - a.providerCount;
  return a.title.localeCompare(b.title);
}

function buildRankingExplanation(params: {
  rank: number;
  title: string;
  bestRank: number;
  bestSourceTier: FusionMergedResult["bestSourceTier"];
  providerCount: number;
  scoreBreakdown: FusionScoreBreakdown;
}): FusionMergedResult["ranking"] {
  return {
    strategy: MERGED_RANKING_STRATEGY,
    rank: params.rank,
    scoreBreakdown: params.scoreBreakdown,
    tieBreakers: {
      bestSourceTier: params.bestSourceTier,
      bestRank: params.bestRank,
      providerCount: params.providerCount,
      title: params.title,
    },
  };
}

function emptyRankingMeta(sourceTierMode: SourceTierMode): FusionRankingMeta {
  return {
    strategy: MERGED_RANKING_STRATEGY,
    sortOrder: mergedSortOrder(sourceTierMode),
    consideredCount: 0,
    returnedCount: 0,
    droppedCount: 0,
    dropped: [],
  };
}

function mergeResults(
  results: ProviderRunResult[],
  maxMergedResults: number,
  sourceTierMode: SourceTierMode,
): { results: FusionMergedResult[]; ranking: FusionRankingMeta } {
  const merged = new Map<string, MergeCandidate>();
  // Whether each merged snippet is the page's own text. A snippet copied from
  // an answer digest is the same text for every citation, so any provider
  // snippet for the page replaces it, however short.
  const snippetFromPage = new Map<string, boolean>();

  for (const provider of results) {
    for (const item of provider.results) {
      const existing = merged.get(item.canonicalUrl);
      if (!existing) {
        snippetFromPage.set(item.canonicalUrl, item.snippetSource === "provider");
        merged.set(item.canonicalUrl, {
          title: item.title,
          url: item.url,
          canonicalUrl: item.canonicalUrl,
          snippet: item.snippet,
          truncated: item.truncated,
          siteName: item.siteName,
          providers: [item.providerId],
          providerCount: 1,
          bestRank: item.rawRank,
          bestSourceTier: item.sourceTier,
          flags: [...item.flags],
          rankings: [
            {
              providerId: item.providerId,
              rawRank: item.rawRank,
              score: item.score,
              nativeScore: item.nativeScore,
              sourceType: item.sourceType,
              sourceTier: item.sourceTier,
              flags: [...item.flags],
            },
          ],
          variants: [item],
        });
        continue;
      }

      existing.variants.push(item);
      // Variants share a dedupe key but may differ in scheme. Upgrade only the
      // scheme so the displayed host stays the first provider's spelling.
      if (existing.url.startsWith("http://") && item.url.startsWith("https://")) {
        existing.url = `https://${existing.url.slice("http://".length)}`;
      }
      if (!existing.providers.includes(item.providerId)) {
        existing.providers.push(item.providerId);
      }
      existing.providerCount = existing.providers.length;
      existing.bestRank = Math.min(existing.bestRank, item.rawRank);
      existing.bestSourceTier = pickHigherSourceTier(existing.bestSourceTier, item.sourceTier);
      existing.flags = mergeFlags(existing.flags, item.flags);
      existing.rankings.push({
        providerId: item.providerId,
        rawRank: item.rawRank,
        score: item.score,
        nativeScore: item.nativeScore,
        sourceType: item.sourceType,
        sourceTier: item.sourceTier,
        flags: [...item.flags],
      });
      if (item.snippet) {
        const existingIsPageSnippet = snippetFromPage.get(item.canonicalUrl) === true;
        const itemIsPageSnippet = item.snippetSource === "provider";
        const better =
          !existing.snippet ||
          (itemIsPageSnippet && !existingIsPageSnippet) ||
          (itemIsPageSnippet === existingIsPageSnippet && existing.snippet.length < item.snippet.length);
        if (better) {
          existing.snippet = item.snippet;
          existing.truncated = item.truncated;
          snippetFromPage.set(item.canonicalUrl, itemIsPageSnippet);
        }
      }
      if (existing.title.length < item.title.length) {
        existing.title = item.title;
      }
      if (!existing.siteName && item.siteName) {
        existing.siteName = item.siteName;
      }
    }
  }

  const rankedCandidates: ScoredMergeCandidate[] = [...merged.values()]
    .map((entry) => {
      const normalized: MergeCandidate = {
        ...entry,
        providers: [...entry.providers].sort(),
        providerCount: entry.providers.length,
        flags: [...entry.flags].sort(),
        rankings: [...entry.rankings].sort((a, b) => {
          if (a.rawRank !== b.rawRank) return a.rawRank - b.rawRank;
          if (sourceTierMode !== "off") {
            const tierDelta = compareSourceTierDesc(a.sourceTier, b.sourceTier);
            if (tierDelta !== 0) return tierDelta;
          }
          return a.providerId.localeCompare(b.providerId);
        }),
        variants: [...entry.variants].sort((a, b) => {
          if (a.rawRank !== b.rawRank) return a.rawRank - b.rawRank;
          if (b.score !== a.score) return b.score - a.score;
          if (sourceTierMode !== "off") {
            const tierDelta = compareSourceTierDesc(a.sourceTier, b.sourceTier);
            if (tierDelta !== 0) return tierDelta;
          }
          return a.providerId.localeCompare(b.providerId);
        }),
      };
      const scoreBreakdown = computeMergedScoreBreakdown(normalized, sourceTierMode);

      return {
        ...normalized,
        score: scoreBreakdown.finalScore,
        scoreBreakdown,
      };
    })
    .sort((a, b) => compareMergedCandidates(a, b, sourceTierMode));

  const mergedResults: FusionMergedResult[] = rankedCandidates
    .slice(0, maxMergedResults)
    .map((entry, index) => {
      const { scoreBreakdown, ...base } = entry;
      return {
        ...base,
        ranking: buildRankingExplanation({
          rank: index + 1,
          title: base.title,
          bestRank: base.bestRank,
          bestSourceTier: base.bestSourceTier,
          providerCount: base.providerCount,
          scoreBreakdown,
        }),
      };
    });

  const dropped = rankedCandidates.slice(maxMergedResults).map((entry, index) => ({
    rank: maxMergedResults + index + 1,
    reason: "maxMergedResults" as const,
    title: entry.title,
    url: entry.url,
    canonicalUrl: entry.canonicalUrl,
    score: entry.score,
    bestRank: entry.bestRank,
    providerCount: entry.providerCount,
  }));

  return {
    results: mergedResults,
    ranking:
      rankedCandidates.length === 0
        ? emptyRankingMeta(sourceTierMode)
        : {
            strategy: MERGED_RANKING_STRATEGY,
            sortOrder: mergedSortOrder(sourceTierMode),
            consideredCount: rankedCandidates.length,
            returnedCount: mergedResults.length,
            droppedCount: dropped.length,
            dropped,
          },
  };
}

type CitationSupportStats = {
  count: number;
  providers: Set<string>;
};

function buildEvidenceTable(
  results: FusionMergedResult[],
  answers: ProviderAnswerDigest[],
): FusionEvidenceTable {
  const citationSupportByUrl = new Map<string, CitationSupportStats>();

  for (const answer of answers) {
    for (const citationUrl of answer.citations) {
      const canonicalCitationUrl = canonicalizeUrl(citationUrl);
      if (!canonicalCitationUrl) {
        continue;
      }

      const existing = citationSupportByUrl.get(canonicalCitationUrl);
      if (existing) {
        existing.count += 1;
        existing.providers.add(answer.providerId);
        continue;
      }

      citationSupportByUrl.set(canonicalCitationUrl, {
        count: 1,
        providers: new Set([answer.providerId]),
      });
    }
  }

  const rows: FusionEvidenceRow[] = results.map((result, index) => {
    const citationSupport = citationSupportByUrl.get(result.canonicalUrl);
    const citationProviders = citationSupport ? [...citationSupport.providers].sort() : [];

    return {
      rowId: result.canonicalUrl,
      rank: index + 1,
      title: result.title,
      url: result.url,
      canonicalUrl: result.canonicalUrl,
      siteName: result.siteName,
      snippet: result.snippet,
      truncated: result.truncated,
      providers: [...result.providers],
      providerCount: result.providerCount,
      bestRank: result.bestRank,
      score: result.score,
      flags: [...result.flags],
      answerCitationSupport: {
        count: citationSupport?.count ?? 0,
        providerCount: citationProviders.length,
        providers: citationProviders,
      },
      providerEvidence: result.variants.map((variant) => ({
        providerId: variant.providerId,
        rawRank: variant.rawRank,
        score: variant.score,
        nativeScore: variant.nativeScore,
        sourceType: variant.sourceType,
        snippet: variant.snippet,
        truncated: variant.truncated,
        snippetSource: variant.snippetSource,
        flags: [...variant.flags],
      })),
    } satisfies FusionEvidenceRow;
  });

  return {
    version: 1,
    columns: EVIDENCE_TABLE_COLUMNS.map((column) => ({ ...column })),
    rowCount: rows.length,
    rows,
  };
}

async function runProvider(params: {
  runtime: SearchRuntime;
  config: unknown;
  brokerConfig: SearchFusionConfig;
  request: ProviderSelectionRequest;
  provider: ResolvedProvider;
  sourceTierMode: SourceTierMode;
  maxSnippetLength: number;
  maxAnswerLength: number;
  signal: AbortSignal;
  deadlineAt: number;
  agentDir?: string;
  runtimeMetadata?: unknown;
}): Promise<ProviderRunResult> {
  const start = Date.now();
  const providerConfig = resolveRuntimeProviderConfig(
    params.request,
    params.brokerConfig,
    params.provider.id,
  );
  const retryPolicy = providerConfig.retry;
  const providerArgs = buildProviderArgs(params.request, params.brokerConfig, params.provider.id);
  const retryHistory: ProviderRunResult["retryHistory"] = [];
  let lastError: string | undefined;
  let lastRawPayload: Record<string, unknown> | undefined;
  let attempts = 0;

  const failure = (error: string): ProviderRunResult => ({
    providerId: params.provider.id,
    label: params.provider.label,
    configured: params.provider.configured,
    ok: false,
    tookMs: Date.now() - start,
    rawCount: 0,
    attempts: Math.max(1, attempts),
    rawPayload: lastRawPayload,
    results: [],
    discardedResults: [],
    retryHistory,
    error,
  });

  for (let attempt = 1; attempt <= retryPolicy.maxAttempts; attempt += 1) {
    attempts = attempt;
    if (Date.now() >= params.deadlineAt) {
      return failure("deadline exceeded");
    }
    if (params.signal.aborted) {
      return failure(
        params.signal.reason instanceof DeadlineExceededError
          ? "deadline exceeded"
          : asErrorMessage(createAbortError(params.signal.reason)),
      );
    }

    try {
      const remainingMs = Math.max(1, params.deadlineAt - Date.now());
      const attemptTimeoutMs = Math.min(providerConfig.timeoutMs, remainingMs);
      const response: { provider: string; result: Record<string, unknown> } =
        await runProviderAttempt({
          providerId: params.provider.id,
          timeoutMs: attemptTimeoutMs,
          parentSignal: params.signal,
          execute: async (signal) =>
            await params.runtime.webSearch.search({
              config: params.config,
              providerId: params.provider.id,
              args: providerArgs,
              signal,
              agentDir: params.agentDir,
              runtimeWebSearch: params.runtimeMetadata,
            }),
        });

      lastRawPayload = response.result;
      const normalized = normalizeProviderPayload({
        providerId: params.provider.id,
        payload: response.result,
        sourceTierMode: params.sourceTierMode,
        maxSnippetLength: params.maxSnippetLength,
        maxAnswerLength: params.maxAnswerLength,
      });

      if (normalized.error) {
        throw new Error(normalized.error);
      }

      const weightedResults = normalized.results.map((result) => ({
        ...result,
        score: applyProviderWeight(result.score, providerConfig.weight),
      }));

      return {
        providerId: params.provider.id,
        label: params.provider.label,
        configured: params.provider.configured,
        ok: true,
        tookMs: Date.now() - start,
        rawCount: normalized.results.length,
        attempts: attempt,
        rawPayload: response.result,
        results: weightedResults,
        discardedResults: normalized.discardedResults,
        answer: normalized.answer,
        retryHistory,
      };
    } catch (error) {
      const deadlineExceeded =
        error instanceof DeadlineExceededError ||
        params.signal.reason instanceof DeadlineExceededError ||
        Date.now() >= params.deadlineAt;
      lastError = deadlineExceeded ? "deadline exceeded" : asErrorMessage(error);
      const canRetry =
        !params.signal.aborted &&
        !deadlineExceeded &&
        attempt < retryPolicy.maxAttempts &&
        shouldRetry(error, lastError);
      if (!canRetry) {
        return failure(lastError);
      }

      const delayMs = computeRetryDelay(retryPolicy, attempt, lastError);
      if (Date.now() + delayMs >= params.deadlineAt) {
        // No time left to wait and retry. The attempt itself finished, so
        // report why it failed rather than a deadline that never fired.
        return failure(lastError);
      }
      retryHistory.push({ attempt, error: lastError, delayMs });
      try {
        await sleep(delayMs, params.signal);
      } catch (sleepError) {
        return failure(
          params.signal.reason instanceof DeadlineExceededError
            ? "deadline exceeded"
            : asErrorMessage(sleepError),
        );
      }
    }
  }

  return failure(lastError ?? "Unknown error");
}

function exposeResult<T extends { rawItem?: unknown }>(result: T, includeRaw: boolean): T {
  if (includeRaw) return result;
  const { rawItem: _rawItem, ...visible } = result;
  void _rawItem;
  return visible as T;
}

function exposeAnswer(
  answer: ProviderAnswerDigest,
  includeRaw: boolean,
): ProviderAnswerDigest {
  if (includeRaw) return answer;
  return {
    ...answer,
    citationDetails: answer.citationDetails.map(({ raw: _raw, ...citation }) => {
      void _raw;
      return citation;
    }),
  };
}

function exposeMergedResult(
  result: FusionMergedResult,
  includeRaw: boolean,
): FusionMergedResult {
  return {
    ...result,
    variants: result.variants.map((variant) => exposeResult(variant, includeRaw)),
  };
}

export async function runSearchFusion(params: {
  runtime: SearchRuntime;
  config: unknown;
  contextConfig?: unknown;
  pluginConfig: unknown;
  request: ProviderSelectionRequest;
  signal?: AbortSignal;
  agentDir?: string;
  runtimeMetadata?: unknown;
  searchConfig?: Record<string, unknown>;
}): Promise<FusionSearchPayload> {
  const start = Date.now();
  const brokerConfig = asConfig(params.pluginConfig);
  const sourceTierMode = coerceSourceTierMode(brokerConfig.sourceTierMode);
  const includeRawPayloads =
    params.request.includeRawPayloads ?? brokerConfig.includeRawPayloads ?? false;
  const includeDiscarded =
    params.request.includeDiscarded ?? brokerConfig.includeDiscarded ?? false;
  const maxSnippetLength = clamp(
    brokerConfig.maxSnippetLength ?? DEFAULT_MAX_SNIPPET_LENGTH,
    100,
    5000,
  );
  // Answers were once capped by maxSnippetLength; never cut them shorter than
  // a configured snippet cap unless maxAnswerLength says so explicitly.
  const maxAnswerLength = clamp(
    brokerConfig.maxAnswerLength ?? Math.max(DEFAULT_MAX_ANSWER_LENGTH, maxSnippetLength),
    100,
    MAX_ANSWER_LENGTH_LIMIT,
  );
  const output = { includeRawPayloads, includeDiscarded, maxSnippetLength, maxAnswerLength };
  const runtimeConfigSnapshot = getRuntimeConfigSnapshot();
  const runtimeConfig = applySearchConfigContext(
    runtimeConfigSnapshot ?? params.contextConfig ?? params.config,
    params.searchConfig,
  );
  const sourceConfig = await resolveRuntimeSourceConfig(params.config);
  const runtimeProviders = await listRuntimeWebSearchProviders(params.runtime, runtimeConfig);
  const availableProviders = discoverProviders({
    providers: runtimeProviders,
    config: sourceConfig,
    fallbackConfig: runtimeConfig,
    catalogConfig: runtimeConfig,
    selfId: SEARCH_FUSION_PROVIDER_ID,
  });
  const selectedProviders = resolveSelectedProviders({
    availableProviders,
    requestMode: params.request.mode,
    requestProviders: params.request.providers,
    requestIntent: params.request.intent,
    config: brokerConfig,
  });

  if (selectedProviders.length === 0) {
    return {
      query: params.request.query,
      provider: SEARCH_FUSION_PROVIDER_ID,
      tookMs: Date.now() - start,
      count: 0,
      configuredProviders: availableProviders
        .filter((provider) => provider.configured)
        .map((provider) => provider.id),
      providersQueried: [],
      providersSucceeded: [],
      providersFailed: [],
      providerDetails: [],
      providerRuns: [],
      discardedResults: [],
      answers: [],
      results: [],
      ranking: emptyRankingMeta(sourceTierMode),
      evidenceTable: buildEvidenceTable([], []),
      output,
      externalContent: {
        untrusted: true,
        source: "web_search",
        provider: SEARCH_FUSION_PROVIDER_ID,
        aggregated: true,
      },
    };
  }

  const maxMergedResults = clamp(
    params.request.maxMergedResults ?? brokerConfig.maxMergedResults ?? DEFAULT_MAX_MERGED_RESULTS,
    1,
    50,
  );
  const totalTimeoutMs = clamp(
    brokerConfig.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS,
    5000,
    180000,
  );
  const deadlineAt = start + totalTimeoutMs;
  const runController = new AbortController();
  const removeOuterRelay = relayAbort(params.signal, runController);
  const deadlineTimer = setTimeout(
    () => runController.abort(new DeadlineExceededError()),
    Math.max(0, deadlineAt - Date.now()),
  );

  const providerRunTasks = selectedProviders.map((provider) => {
    const startedAt = Date.now();
    return {
      provider,
      startedAt,
      promise: raceWithSignal(
        resolveDelegatedRuntimeConfig({
          provider,
          runtimeProviders,
          runtimeConfig,
          sourceConfig,
        }).then((providerConfig) =>
          runProvider({
            runtime: params.runtime,
            config: providerConfig,
            brokerConfig,
            request: params.request,
            provider,
            sourceTierMode,
            maxSnippetLength,
            maxAnswerLength,
            signal: runController.signal,
            deadlineAt,
            agentDir: params.agentDir,
            runtimeMetadata: params.runtimeMetadata,
          }),
        ),
        runController.signal,
      ).catch((error) => {
        const rejection: ProviderRunTaskRejection = {
          error,
          tookMs: Math.max(0, Date.now() - startedAt),
        };
        throw rejection;
      }),
    };
  });

  let settledProviderRuns: PromiseSettledResult<ProviderRunResult>[];
  try {
    settledProviderRuns = await Promise.allSettled(
      providerRunTasks.map((task) => task.promise),
    );
  } finally {
    clearTimeout(deadlineTimer);
    removeOuterRelay();
  }
  const providerRuns = settledProviderRuns.map((settled, index) => {
    if (settled.status === "fulfilled") {
      return settled.value;
    }

    const rejection = isProviderRunTaskRejection(settled.reason) ? settled.reason : undefined;
    return asUnhandledProviderFailure({
      provider: providerRunTasks[index].provider,
      tookMs: rejection?.tookMs ?? Math.max(0, Date.now() - providerRunTasks[index].startedAt),
      error: rejection?.error ?? settled.reason,
    });
  });

  const merged = mergeResults(providerRuns.filter((run) => run.ok), maxMergedResults, sourceTierMode);
  const mergedResults = merged.results;
  const internalDiscardedResults = providerRuns.flatMap((run) => run.discardedResults);
  const internalAnswers = providerRuns
    .map((run) => run.answer)
    .filter((answer): answer is NonNullable<ProviderRunResult["answer"]> => Boolean(answer));
  const answers = internalAnswers.map((answer) => exposeAnswer(answer, includeRawPayloads));
  const visibleMergedResults = mergedResults.map((result) =>
    exposeMergedResult(result, includeRawPayloads),
  );
  const discardedResults = includeDiscarded
    ? internalDiscardedResults.map((result) => exposeResult(result, includeRawPayloads))
    : [];

  return {
    query: params.request.query,
    provider: SEARCH_FUSION_PROVIDER_ID,
    tookMs: Date.now() - start,
    count: mergedResults.length,
    configuredProviders: availableProviders.filter((provider) => provider.configured).map((provider) => provider.id),
    providersQueried: selectedProviders.map((provider) => provider.id),
    providersSucceeded: providerRuns.filter((run) => run.ok).map((run) => run.providerId),
    providersFailed: providerRuns
      .filter((run) => !run.ok && run.error)
      .map((run) => ({ provider: run.providerId, error: run.error ?? "Unknown error" })),
    providerDetails: providerRuns.map((run) => ({
      provider: run.providerId,
      ok: run.ok,
      tookMs: run.tookMs,
      rawCount: run.rawCount,
      discardedCount: run.discardedResults.length,
      attempts: run.attempts,
      configured: run.configured,
      error: run.error,
    })),
    providerRuns: providerRuns.map((run) => ({
      provider: run.providerId,
      ok: run.ok,
      tookMs: run.tookMs,
      rawCount: run.rawCount,
      discardedCount: run.discardedResults.length,
      attempts: run.attempts,
      configured: run.configured,
      error: run.error,
      answer: run.answer ? exposeAnswer(run.answer, includeRawPayloads) : undefined,
      results: run.results.map((result) => exposeResult(result, includeRawPayloads)),
      discardedResults: includeDiscarded
        ? run.discardedResults.map((result) => exposeResult(result, includeRawPayloads))
        : [],
      ...(includeRawPayloads ? { rawPayload: run.rawPayload } : {}),
      retryHistory: run.retryHistory,
    })),
    discardedResults,
    answers,
    results: visibleMergedResults,
    ranking: merged.ranking,
    evidenceTable: buildEvidenceTable(visibleMergedResults, answers),
    output,
    externalContent: {
      untrusted: true,
      source: "web_search",
      provider: SEARCH_FUSION_PROVIDER_ID,
      aggregated: true,
    },
  };
}

/**
 * Model-visible subset of a fusion payload: what an agent reads to answer.
 * Ranking internals, per-provider runs and the evidence table stay in tool details.
 */
export function compactSearchPayload(payload: FusionSearchPayload) {
  return {
    query: payload.query,
    providersSucceeded: payload.providersSucceeded,
    providersFailed: payload.providersFailed,
    answers: payload.answers.map((answer) => ({
      provider: answer.providerId,
      answer: answer.fullContent,
      ...(answer.truncated ? { truncated: true } : {}),
      citations: answer.citations,
    })),
    results: payload.results.map((result) => ({
      title: result.title,
      url: result.url,
      ...(result.snippet ? { snippet: result.snippet } : {}),
      ...(result.truncated ? { truncated: true } : {}),
      providers: result.providers,
    })),
    externalContent: payload.externalContent,
  };
}

export function renderFusionSummary(payload: FusionSearchPayload, includeFailures = false): string {
  const lines: string[] = [];
  lines.push(
    `Search broker ran ${payload.providersQueried.length} provider${payload.providersQueried.length === 1 ? "" : "s"} in ${payload.tookMs}ms.`,
  );

  if (payload.results.length > 0) {
    lines.push("");
    lines.push(`Merged results (${payload.results.length}):`);
    payload.results.forEach((result, index) => {
      lines.push(`${index + 1}. ${result.title}`);
      lines.push(`   ${result.url}`);
      lines.push(
        `   Providers: ${result.providers.join(", ")} • Best rank: #${result.bestRank} • Source tier: ${result.bestSourceTier}`,
      );
      if (result.flags.length > 0) {
        lines.push(`   Flags: ${result.flags.join(", ")}`);
      }
      if (result.snippet) {
        lines.push(`   ${result.snippet}`);
      }
    });
  } else {
    lines.push("");
    lines.push("No merged results.");
  }

  if (payload.discardedResults.length > 0) {
    lines.push("");
    lines.push(`Preserved ${payload.discardedResults.length} non-merged item${payload.discardedResults.length === 1 ? "" : "s"} as provenance evidence.`);
  }

  if (payload.answers.length > 0) {
    lines.push("");
    lines.push("Provider answer digests:");
    for (const answer of payload.answers) {
      lines.push(`- ${answer.providerId}: ${answer.summary}`);
    }
  }

  lines.push("");
  lines.push("Provider status:");
  for (const detail of payload.providerDetails) {
    if (!includeFailures && !detail.ok) {
      continue;
    }
    const attemptText = detail.attempts > 1 ? `, ${detail.attempts} attempts` : "";
    lines.push(
      `- ${detail.provider}: ${detail.ok ? `ok (${detail.rawCount} hits, ${detail.tookMs}ms${attemptText})` : `failed (${detail.tookMs}ms${attemptText})${detail.error ? ` — ${detail.error}` : ""}`}`,
    );
  }

  if (includeFailures && payload.providersFailed.length > 0) {
    lines.push("");
    lines.push("Failures:");
    for (const failure of payload.providersFailed) {
      lines.push(`- ${failure.provider}: ${failure.error}`);
    }
  }

  return lines.join("\n");
}

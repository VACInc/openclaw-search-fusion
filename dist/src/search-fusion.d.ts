import type { FusionSearchPayload, ProviderSelectionRequest, RuntimeWebSearchProvider, SearchRuntime } from "./types.js";
/** Prefer the async listing (OpenClaw 2026.10+); the sync one is removed in January 2027. */
export declare function listRuntimeWebSearchProviders(runtime: SearchRuntime, config: unknown): Promise<RuntimeWebSearchProvider[]>;
export declare function runSearchFusion(params: {
    runtime: SearchRuntime;
    config: unknown;
    contextConfig?: unknown;
    pluginConfig: unknown;
    request: ProviderSelectionRequest;
    signal?: AbortSignal;
    agentDir?: string;
    runtimeMetadata?: unknown;
    searchConfig?: Record<string, unknown>;
}): Promise<FusionSearchPayload>;
export declare function renderFusionSummary(payload: FusionSearchPayload, includeFailures?: boolean): string;

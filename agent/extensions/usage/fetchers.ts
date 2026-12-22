/** Per-provider usage fetchers with an error boundary around each API call. */
import {
  fetchBasetenUsage,
  fetchClaudeUsageWithFallback,
  fetchCodexUsage,
  fetchDeepSeekBalance,
  fetchFireworksUsage,
  fetchKimiUsage,
  fetchMiniMaxUsage,
  fetchMoonshotBalance,
  fetchOllamaCloudUsage,
  fetchOpenCodeGoUsage,
  fetchRadiusUsage,
  fetchOpenRouterUsage,
  fetchVercelCredits,
  fetchXaiUsage,
  fetchZaiUsage,
  type FetchAllUsagesConfig,
  type ProviderKey,
  type UsageData,
} from "./core.js";

/**
 * Fetch one provider's usage. The provider's config carries the shared HTTP
 * timeout; any unexpected throw (including an unknown provider id) becomes an
 * error result for that provider instead of rejecting the whole poll.
 */
export async function fetchUsageWithToken(
  provider: ProviderKey,
  token: string,
  signal: AbortSignal,
  config: FetchAllUsagesConfig,
): Promise<UsageData> {
  const requestConfig = { ...config, signal };
  try {
    switch (provider) {
      case "codex": return await fetchCodexUsage(token, requestConfig);
      case "claude": return await fetchClaudeUsageWithFallback(token, requestConfig);
      case "zai": return await fetchZaiUsage(token, "zai", requestConfig);
      case "zai-cn": return await fetchZaiUsage(token, "zai-cn", requestConfig);
      case "kimi": return await fetchKimiUsage(token, requestConfig);
      case "minimax": return await fetchMiniMaxUsage(token, "minimax", requestConfig);
      case "minimax-cn": return await fetchMiniMaxUsage(token, "minimax-cn", requestConfig);
      case "openrouter": return await fetchOpenRouterUsage(token, requestConfig);
      case "deepseek": return await fetchDeepSeekBalance(token, requestConfig);
      case "moonshot": return await fetchMoonshotBalance(token, "moonshot", requestConfig);
      case "moonshot-cn": return await fetchMoonshotBalance(token, "moonshot-cn", requestConfig);
      case "baseten": return await fetchBasetenUsage(token, requestConfig);
      case "vercel": return await fetchVercelCredits(token, requestConfig);
      case "fireworks": return await fetchFireworksUsage(token, requestConfig);
      case "xai": return await fetchXaiUsage(token, requestConfig);
      case "opencode-go": return await fetchOpenCodeGoUsage(token, requestConfig);
      case "ollama-cloud": return await fetchOllamaCloudUsage(token, requestConfig);
      case "radius": return await fetchRadiusUsage(token, requestConfig);
      default:
        throw new Error(`no usage fetcher for provider ${String(provider)}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { session: 0, weekly: 0, error: message };
  }
}

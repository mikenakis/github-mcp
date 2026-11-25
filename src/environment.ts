import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { LongCallTestLogObject } from "./long-call-test-log.ts";
import type { RepositoryCache } from "./repository-cache.ts";

/**
 * [Claude] The OAuth provider is configured when the module loads, before any environment exists, so the public
 * origin is a constant here instead of a variable in `wrangler.jsonc`.
 */
export const publicOrigin = "https://github-mcp.example.com";

export interface Environment {
	OAUTH_KV: KVNamespace;
	OAUTH_PROVIDER: OAuthHelpers;
	REPOSITORY_CACHE: DurableObjectNamespace<RepositoryCache>;
	LONG_CALL_TEST_LOG: DurableObjectNamespace<LongCallTestLogObject>;
	ALLOWED_GITHUB_LOGIN: string;
	GITHUB_TOKEN: string;
	GITHUB_OAUTH_CLIENT_ID: string;
	GITHUB_OAUTH_CLIENT_SECRET: string;
}

/**
 * [Claude] Represents what the OAuth provider stores with each grant and hands to the MCP handler as `ctx.props`.
 */
export interface GrantProperties {
	githubLogin: string;
	clientName: string | undefined;
}

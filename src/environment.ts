import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { RepositoryCache } from "./repository-cache.ts";

export interface Environment {
	OAUTH_KV: KVNamespace;
	OAUTH_PROVIDER: OAuthHelpers;
	REPOSITORY_CACHE: DurableObjectNamespace<RepositoryCache>;
	DOMAIN: string;
	ALLOWED_GITHUB_LOGIN: string;
	GITHUB_TOKEN: string;
	GITHUB_OAUTH_CLIENT_ID: string;
	GITHUB_OAUTH_CLIENT_SECRET: string;
}

/**
 * [Claude] Returns the origin at which the Worker is reached, made from the domain of its custom domain route.
 */
export function publicOrigin( environment: Environment ): string {
	return `https://${environment.DOMAIN}`;
}

/**
 * [Claude] Represents the settings of the installation that the actions need.
 */
export interface Settings {
	/**
	 * [Claude] Is the domain at which the Worker is reached, which also names the apps in the addresses of their commits.
	 */
	domain: string;
}

export function settingsFromEnvironment( environment: Environment ): Settings {
	return { domain: environment.DOMAIN };
}

/**
 * [Claude] Represents what the OAuth provider stores with each grant and hands to the MCP handler as `ctx.props`.
 */
export interface GrantProperties {
	githubLogin: string;
	clientName: string | undefined;
}

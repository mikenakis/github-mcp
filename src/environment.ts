import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { BatchRunner } from "./batch-runner.ts";
import { dateFormat } from "./history.ts";
import type { MoveRunWaiter } from "./move-run-waiter.ts";
import type { RepositoryCache } from "./repository-cache.ts";

export interface Environment {
	OAUTH_KV: KVNamespace;
	OAUTH_PROVIDER: OAuthHelpers;
	REPOSITORY_CACHE: DurableObjectNamespace<RepositoryCache>;
	MOVE_RUN_WAITER: DurableObjectNamespace<MoveRunWaiter>;
	BATCH_RUNNER: DurableObjectNamespace<BatchRunner>;
	DOMAIN: string;
	ALLOWED_GITHUB_LOGIN: string;
	TIME_ZONE?: string;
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
	/**
	 * [Claude] Is the IANA time zone in which the actions show dates, such as "Europe/Amsterdam".
	 */
	timeZone: string;
}

/**
 * [Claude] Returns the settings from the variables of the Worker.
 * The time zone is UTC when TIME_ZONE is missing or blank, and a time zone that the runtime does not know fails every
 * request, so that the mistake shows at once.
 */
export function settingsFromEnvironment( environment: Environment ): Settings {
	const timeZone = environment.TIME_ZONE?.trim() || "UTC";
	try {
		dateFormat( timeZone );
	} catch {
		throw new Error( `TIME_ZONE "${timeZone}" is not a time zone that the Worker knows; give an IANA name such as "Europe/Amsterdam".` );
	}
	return { domain: environment.DOMAIN, timeZone };
}

/**
 * [Claude] Represents what the OAuth provider stores with each grant and hands to the MCP handler as `ctx.props`.
 */
export interface GrantProperties {
	githubLogin: string;
	clientName: string | undefined;
}

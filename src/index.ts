import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { authorizationHandler } from "./authorization.ts";
import { durableBackgroundBatches } from "./batch-runner.ts";
import { publicOrigin, settingsFromEnvironment, type Environment, type GrantProperties } from "./environment.ts";
import { durableMoveRunWaiters, nudge } from "./move-run-waiter.ts";
import { parseNudgePath } from "./move-workflow.ts";
import { durableQueryService } from "./repository-cache.ts";
import { createServer } from "./tools.ts";

export { BatchRunner } from "./batch-runner.ts";
export { MoveRunWaiter } from "./move-run-waiter.ts";
export { RepositoryCache } from "./repository-cache.ts";

const scope = "files";
const ninetyDaysInSeconds = 90 * 24 * 60 * 60;

/**
 * [Claude] Serves the MCP endpoint; the OAuth provider calls it only for requests with a valid access token, and puts
 * the properties stored at sign-in into `ctx.props`.
 */
const mcpHandler: ExportedHandlerWithFetch<Environment> = {
	async fetch( request, environment, context ) {
		const properties = ( context as ExecutionContext & { props: GrantProperties } ).props;
		const fetcher = ( input: string, init?: RequestInit ) => fetch( input, init );
		const queries = durableQueryService( environment );
		const waiters = durableMoveRunWaiters( environment, publicOrigin( environment ) );
		const background = durableBackgroundBatches( environment );
		const handler = createMcpHandler( () => createServer( environment.GITHUB_TOKEN, fetcher, properties.clientName,
			settingsFromEnvironment( environment ), queries, waiters, background ), {
			route: "/mcp",
			allowedHostnames: [ environment.DOMAIN ]
		} );
		return await handler( request, environment, context );
	}
};

type ExportedHandlerWithFetch<E> = ExportedHandler<E> & Required<Pick<ExportedHandler<E>, "fetch">>;

/**
 * [Claude] Returns the OAuth provider, which serves the endpoints of the sign-in and passes the MCP requests on to
 * `mcpHandler`.
 * Its metadata names the public origin, which comes from the environment, so it is made at the first request instead
 * of when the module loads.
 */
function oauthProvider( origin: string ): OAuthProvider<Environment> {
	return new OAuthProvider<Environment>( {
		apiRoute: "/mcp",
		apiHandler: mcpHandler,
		defaultHandler: authorizationHandler,
		authorizeEndpoint: "/authorize",
		tokenEndpoint: "/token",
		clientRegistrationEndpoint: "/register",
		scopesSupported: [ scope ],
		refreshTokenTTL: ninetyDaysInSeconds,
		refreshTokenIdleTTL: ninetyDaysInSeconds,
		resourceMetadata: {
			resource: `${origin}/mcp`,
			authorization_servers: [ origin ]
		}
	} );
}

let provider: OAuthProvider<Environment> | undefined;

export default {
	async fetch( request, environment, context ) {
		// [Claude] Serve the nudges of the move workflow without a sign-in, because a nudge only makes the server look at
		// a run that the server itself started and is watching.
		const nudged = request.method === "POST" ? parseNudgePath( new URL( request.url ).pathname ) : undefined;
		if( nudged !== undefined ) {
			await nudge( environment, nudged.repository, nudged.runId );
			return new Response( null, { status: 204 } );
		}
		provider ??= oauthProvider( publicOrigin( environment ) );
		return provider.fetch( request, environment, context );
	}
} satisfies ExportedHandlerWithFetch<Environment>;

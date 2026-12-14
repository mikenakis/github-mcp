import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { authorizationHandler } from "./authorization.ts";
import { publicOrigin, settingsFromEnvironment, type Environment, type GrantProperties } from "./environment.ts";
import { durableMoveRunWaiters, nudge } from "./move-run-waiter.ts";
import { parseNudgePath } from "./move-workflow.ts";
import { repositoryKey, type QueryService } from "./queries.ts";
import { createServer } from "./tools.ts";

export { MoveRunWaiter } from "./move-run-waiter.ts";
export { RepositoryCache } from "./repository-cache.ts";

const scope = "files";
const ninetyDaysInSeconds = 90 * 24 * 60 * 60;

/**
 * [Claude] Returns a query service that runs each query in the Durable Object of its repository, where the blobs of
 * the repository are cached, and that has its own CPU limit, apart from the one of this invocation.
 * The name search over many repositories calls one Durable Object per repository, each of which makes its own
 * requests to GitHub, so that this invocation stays within the 50 requests that the Workers Free plan allows it.
 */
function durableQueryService( environment: Environment ): QueryService {
	const cacheOf = ( repository: string ) =>
		environment.REPOSITORY_CACHE.get( environment.REPOSITORY_CACHE.idFromName( repositoryKey( repository ) ) );
	return {
		run: ( repository, request ) => cacheOf( repository ).run( repository, request ),
		remember: ( repository, blobs ) => cacheOf( repository ).remember( repository, [ ...blobs ] ),
		matchPaths: ( repository, pattern ) => cacheOf( repository ).matchPaths( repository, pattern )
	};
}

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
		const handler = createMcpHandler( () => createServer( environment.GITHUB_TOKEN, fetcher, properties.clientName,
			settingsFromEnvironment( environment ), queries, waiters ), {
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
		// a run that a call of the server is waiting for.
		const nudged = request.method === "POST" ? parseNudgePath( new URL( request.url ).pathname ) : undefined;
		if( nudged !== undefined ) {
			await nudge( environment, nudged.repository, nudged.runId );
			return new Response( null, { status: 204 } );
		}
		provider ??= oauthProvider( publicOrigin( environment ) );
		return provider.fetch( request, environment, context );
	}
} satisfies ExportedHandlerWithFetch<Environment>;

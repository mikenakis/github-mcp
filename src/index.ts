import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { authorizationHandler } from "./authorization.ts";
import { publicOrigin, type Environment, type GrantProperties } from "./environment.ts";
import { repositoryKey, type QueryService } from "./queries.ts";
import { createServer } from "./tools.ts";

export { RepositoryCache } from "./repository-cache.ts";
export { LongCallTestLogObject } from "./long-call-test-log.ts";

const scope = "files";
const ninetyDaysInSeconds = 90 * 24 * 60 * 60;

/**
 * [Claude] Returns a query service that runs each query in the Durable Object of its repository, where the blobs of
 * the repository are cached, and that has its own CPU limit, apart from the one of this invocation.
 */
function durableQueryService( environment: Environment ): QueryService {
	const cacheOf = ( repository: string ) =>
		environment.REPOSITORY_CACHE.get( environment.REPOSITORY_CACHE.idFromName( repositoryKey( repository ) ) );
	return {
		run: ( repository, request ) => cacheOf( repository ).run( repository, request ),
		remember: ( repository, blobs ) => cacheOf( repository ).remember( repository, [ ...blobs ] )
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
		const testLog = environment.LONG_CALL_TEST_LOG.get( environment.LONG_CALL_TEST_LOG.idFromName( "log" ) );
		const handler = createMcpHandler( () => createServer( environment.GITHUB_TOKEN, fetcher, properties.clientName, queries,
			testLog ), {
			route: "/mcp",
			allowedHostnames: [ new URL( publicOrigin ).hostname ]
		} );
		return await handler( request, environment, context );
	}
};

type ExportedHandlerWithFetch<E> = ExportedHandler<E> & Required<Pick<ExportedHandler<E>, "fetch">>;

export default new OAuthProvider<Environment>( {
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
		resource: `${publicOrigin}/mcp`,
		authorization_servers: [ publicOrigin ]
	}
} );

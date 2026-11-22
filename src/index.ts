import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { authorizationHandler } from "./authorization.ts";
import { publicOrigin, type Environment, type GrantProperties } from "./environment.ts";
import { createServer } from "./tools.ts";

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
		const handler = createMcpHandler( () => createServer( environment.GITHUB_TOKEN, fetcher, properties.clientName ), {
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

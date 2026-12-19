import { AuthorizationError, authorizationErrorRedirect, type AuthRequest, type ConsentDescription } from "@cloudflare/workers-oauth-provider";
import { publicOrigin, type Environment, type GrantProperties } from "./environment.ts";
import { assert } from "./failure.ts";
import { favicon, faviconIco, landingPage } from "./landing-page.ts";

/**
 * [Claude] Handles everything that is not an MCP request: the landing page and its favicons, the consent page, the
 * sign-in through GitHub, and its callback. The OAuth provider itself serves discovery, client registration and the token endpoint.
 */
export const authorizationHandler: ExportedHandler<Environment> = {
	async fetch( request, environment ) {
		const url = new URL( request.url );
		try {
			if( url.pathname === "/authorize" && request.method === "GET" )
				return await showConsent( request, environment );
			if( url.pathname === "/authorize" && request.method === "POST" )
				return await handleConsent( request, environment );
			if( url.pathname === "/callback" && request.method === "GET" )
				return await handleGitHubCallback( request, environment );
			if( url.pathname === "/" )
				return landingPage();
			if( url.pathname === "/favicon.svg" )
				return favicon();
			if( url.pathname === "/favicon.ico" )
				return faviconIco();
			return new Response( "Not found\n", { status: 404 } );
		} catch( error ) {
			if( error instanceof AuthorizationError ) {
				if( error.redirectTo !== undefined )
					return Response.redirect( error.redirectTo, 302 );
				return htmlPage( "Sign-in failed", `<p>${escaped( error.description )}</p>`, 400 );
			}
			throw error;
		}
	}
};

const githubAuthorizeUrl = "https://github.com/login/oauth/authorize";
const githubTokenUrl = "https://github.com/login/oauth/access_token";
const githubUserUrl = "https://api.github.com/user";

async function showConsent( request: Request, environment: Environment ): Promise<Response> {
	const oauth = environment.OAUTH_PROVIDER;
	const authRequest = await oauth.parseAuthRequest( request );
	const description = await oauth.describeConsent( authRequest );
	const consent = await oauth.beginConsent( authRequest );
	const body = consentBody( description, consent.handle );
	return htmlPage( "Allow access to the files?", body, 200, consent.headers );
}

function consentBody( description: ConsentDescription, handle: string ): string {
	const loopbackWarning = description.redirectIsLoopback
		? "<p><strong>Warning:</strong> the answer goes to a program on this computer, which may not be the app it claims to be.</p>"
		: "";
	return `
		<p><strong>${escaped( description.clientName )}</strong> asks to read and change the files of every GitHub repository that this server reaches, and to create repositories.</p>
		<p>The answer goes to <strong>${escaped( description.redirectHost )}</strong>.</p>
		${loopbackWarning}
		<p>Allowing it takes you to GitHub to confirm who you are.</p>
		<form method="post" action="/authorize">
			<input type="hidden" name="handle" value="${escaped( handle )}">
			<button type="submit" name="decision" value="allow">Allow</button>
			<button type="submit" name="decision" value="deny">Deny</button>
		</form>`;
}

async function handleConsent( request: Request, environment: Environment ): Promise<Response> {
	const oauth = environment.OAUTH_PROVIDER;
	const form = await request.formData();
	const handle = String( form.get( "handle" ) ?? "" );
	if( form.get( "decision" ) !== "allow" ) {
		const denied = await oauth.denyConsent( request, handle );
		return new Response( null, { status: 302, headers: denied.headers } );
	}
	const approved = await oauth.approveConsent( request, handle );
	const verifier = randomToken();
	const upstream = await oauth.beginUpstream( approved.request, { data: { verifier }, headers: approved.headers } );
	const githubUrl = new URL( githubAuthorizeUrl );
	githubUrl.searchParams.set( "client_id", environment.GITHUB_OAUTH_CLIENT_ID );
	githubUrl.searchParams.set( "redirect_uri", `${publicOrigin( environment )}/callback` );
	githubUrl.searchParams.set( "state", upstream.state );
	githubUrl.searchParams.set( "code_challenge", await codeChallengeFromVerifier( verifier ) );
	githubUrl.searchParams.set( "code_challenge_method", "S256" );
	githubUrl.searchParams.set( "allow_signup", "false" );
	upstream.headers.set( "Location", githubUrl.toString() );
	return new Response( null, { status: 302, headers: upstream.headers } );
}

/**
 * [Claude] Finishes the sign-in: exchanges the code from GitHub for a token, uses that token once to learn who signed
 * in, and lets in only the allowed GitHub account. The GitHub token of the user is not kept; the tools work with the
 * repository token of the Worker.
 */
async function handleGitHubCallback( request: Request, environment: Environment ): Promise<Response> {
	const oauth = environment.OAUTH_PROVIDER;
	const resumed = await oauth.finishUpstream<{ verifier: string }>( request );
	const url = new URL( request.url );
	const code = url.searchParams.get( "code" );
	if( url.searchParams.get( "error" ) !== null || code === null )
		return redirectWithError( resumed.request, resumed.headers, "GitHub sign-in was declined or failed." );
	const githubToken = await githubTokenFromCode( environment, code, resumed.data.verifier );
	const githubUser = await githubUserFromToken( githubToken );
	if( githubUser.login.toLowerCase() !== environment.ALLOWED_GITHUB_LOGIN.toLowerCase() )
		return redirectWithError( resumed.request, resumed.headers, `The GitHub account "${githubUser.login}" is not allowed.` );
	const client = await oauth.lookupClient( resumed.request.clientId );
	const properties: GrantProperties = { githubLogin: githubUser.login, clientName: client?.clientName };
	const completed = await oauth.completeAuthorization( {
		request: resumed.request,
		userId: String( githubUser.id ),
		metadata: { githubLogin: githubUser.login },
		scope: resumed.request.scope,
		props: properties
	} );
	resumed.headers.set( "Location", completed.redirectTo );
	return new Response( null, { status: 302, headers: resumed.headers } );
}

function redirectWithError( authRequest: AuthRequest, headers: Headers, description: string ): Response {
	headers.set( "Location", authorizationErrorRedirect( authRequest, "access_denied", description ) );
	return new Response( null, { status: 302, headers } );
}

async function githubTokenFromCode( environment: Environment, code: string, verifier: string ): Promise<string> {
	const response = await fetch( githubTokenUrl, {
		method: "POST",
		headers: { "Accept": "application/json", "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "github-mcp" },
		body: new URLSearchParams( {
			client_id: environment.GITHUB_OAUTH_CLIENT_ID,
			client_secret: environment.GITHUB_OAUTH_CLIENT_SECRET,
			code,
			redirect_uri: `${publicOrigin( environment )}/callback`,
			code_verifier: verifier
		} )
	} );
	const body = await response.json() as { access_token?: string; error?: string; error_description?: string };
	if( !response.ok || body.access_token === undefined )
		throw new Error( `GitHub refused the code: ${body.error ?? response.status} ${body.error_description ?? ""}` );
	return body.access_token;
}

async function githubUserFromToken( token: string ): Promise<{ id: number; login: string }> {
	const response = await fetch( githubUserUrl, {
		headers: { "Authorization": `Bearer ${token}`, "Accept": "application/vnd.github+json", "User-Agent": "github-mcp" }
	} );
	if( !response.ok )
		throw new Error( `GitHub refused to identify the user: HTTP ${response.status}` );
	const user = await response.json() as { id: number; login: string };
	assert( typeof user.id === "number" && typeof user.login === "string" );
	return user;
}

function randomToken(): string {
	const bytes = crypto.getRandomValues( new Uint8Array( 32 ) );
	return base64UrlFromBytes( bytes );
}

async function codeChallengeFromVerifier( verifier: string ): Promise<string> {
	const digest = await crypto.subtle.digest( "SHA-256", new TextEncoder().encode( verifier ) );
	return base64UrlFromBytes( new Uint8Array( digest ) );
}

function base64UrlFromBytes( bytes: Uint8Array ): string {
	let binary = "";
	for( const byte of bytes )
		binary += String.fromCharCode( byte );
	return btoa( binary ).replaceAll( "+", "-" ).replaceAll( "/", "_" ).replace( /=+$/, "" );
}

function escaped( text: string ): string {
	return text.replaceAll( "&", "&amp;" ).replaceAll( "<", "&lt;" ).replaceAll( ">", "&gt;" ).replaceAll( "\"", "&quot;" ).replaceAll( "'", "&#39;" );
}

function htmlPage( title: string, body: string, status: number, headers?: Headers ): Response {
	const responseHeaders = new Headers( headers );
	responseHeaders.set( "Content-Type", "text/html; charset=utf-8" );
	const html = `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<title>${escaped( title )}</title>
	<style>
		body { font-family: system-ui, sans-serif; max-width: 32rem; margin: 3rem auto; padding: 0 1rem; line-height: 1.5; }
		button { font-size: 1rem; padding: 0.5rem 1.25rem; margin-right: 0.5rem; }
	</style>
</head>
<body>
	<h1>${escaped( title )}</h1>
	${body}
</body>
</html>`;
	return new Response( html, { status, headers: responseHeaders } );
}

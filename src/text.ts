import { assert, ToolFailure } from "./failure.ts";
import type { CommitDescription, Signature } from "./github.ts";

/**
 * [Claude] Returns the path in canonical form (forward slashes, no leading or trailing slash), or throws if it is
 * not a plain relative path inside the repository.
 */
export function repositoryPathFromUserPath( userPath: string ): string {
	const path = userPath.replaceAll( "\\", "/" ).replace( /^\/+/, "" ).replace( /\/+$/, "" );
	const segments = path.split( "/" );
	for( const segment of segments )
		if( segment === "" || segment === "." || segment === ".." )
			throw new ToolFailure( `Invalid path: "${userPath}". Use a plain path relative to the root of the repository.` );
	return path;
}

function occurrenceCount( text: string, passage: string ): number {
	assert( passage.length > 0 );
	let count = 0;
	let index = text.indexOf( passage );
	while( index !== -1 ) {
		count++;
		index = text.indexOf( passage, index + passage.length );
	}
	return count;
}

function requireUniquePassage( text: string, passage: string, path: string ): number {
	if( passage.length === 0 )
		throw new ToolFailure( "The passage to look for is empty." );
	const count = occurrenceCount( text, passage );
	if( count === 0 )
		throw new ToolFailure( `The passage was not found in "${path}". Read the file again and quote it exactly.` );
	if( count > 1 )
		throw new ToolFailure( `The passage occurs ${count} times in "${path}". Quote a longer passage that occurs once.` );
	return text.indexOf( passage );
}

export function textWithReplacement( text: string, path: string, oldPassage: string, newPassage: string ): string {
	const index = requireUniquePassage( text, oldPassage, path );
	return text.slice( 0, index ) + newPassage + text.slice( index + oldPassage.length );
}

/**
 * [Claude] Returns the text with the insertion placed right after the anchor passage, which must occur exactly once;
 * without an anchor, the insertion goes at the end, on a line of its own.
 */
export function textWithInsertion( text: string, path: string, anchorPassage: string | undefined, insertion: string ): string {
	if( anchorPassage === undefined ) {
		const separator = text.length === 0 || text.endsWith( "\n" ) ? "" : "\n";
		const terminator = insertion.endsWith( "\n" ) ? "" : "\n";
		return text + separator + insertion + terminator;
	}
	const index = requireUniquePassage( text, anchorPassage, path ) + anchorPassage.length;
	return text.slice( 0, index ) + insertion + text.slice( index );
}

/**
 * [Claude] Maps the `client_name` that known MCP clients register with to the app that they are credited as.
 * [Claude] Getting Claude Code and Voice Claude to register with these names is still to be worked out.
 */
const knownApps: ReadonlyMap<string, Signature> = new Map( [
	[ "claude.code", { name: "Claude Code", email: "claude.code@example.com" } ],
	[ "voice.claude", { name: "Voice Claude", email: "voice.claude@example.com" } ]
] );

const unknownApp: Signature = { name: "Unknown", email: "unknown@example.com" };

/**
 * [Claude] Returns the name and address of the app that registered with the `client_name`, which its commits name as
 * author and co-author.
 */
export function appFromClientName( clientName: string | undefined ): Signature {
	const name = ( clientName ?? "" ).replace( /[<>]/g, "" ).replace( /\s+/g, " " ).trim();
	if( name === "" )
		return unknownApp;
	const known = knownApps.get( name.toLowerCase() );
	if( known !== undefined )
		return known;
	const localPart = name.toLowerCase().replace( /[^a-z0-9]+/g, "-" ).replace( /^-+|-+$/g, "" );
	if( localPart === "" )
		return unknownApp;
	return { name, email: `${localPart}@example.com` };
}

/**
 * [Claude] Returns the commit that the app makes with the message: authored by the app, with a `Co-Authored-By:` line
 * that also names the app, as the commits of Claude Code do.
 */
export function commitFromMessage( message: string, clientName: string | undefined ): CommitDescription {
	const summary = message.trim();
	if( summary === "" )
		throw new ToolFailure( "The commit message is empty. Say briefly what changed." );
	const app = appFromClientName( clientName );
	return { message: `${summary}\n\nCo-Authored-By: ${app.name} <${app.email}>\n`, author: app };
}

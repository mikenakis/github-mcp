/**
 * [Claude] Represents a failure that the AI client caused or can act on (a missing file, a stale version, an
 * ambiguous passage); its message is returned to the client as the tool result.
 */
export class ToolFailure extends Error {
	constructor( message: string ) {
		super( message );
		this.name = "ToolFailure";
	}
}

/**
 * [Claude] Represents a broken assumption inside GitHub MCP itself, as opposed to a mistake of the client.
 */
export class AssertionFailure extends Error {
	constructor( message: string ) {
		super( message );
		this.name = "AssertionFailure";
	}
}

export function assert( condition: boolean, message = "Assertion failed" ): asserts condition {
	if( !condition )
		throw new AssertionFailure( message );
}

/**
 * [Claude] Represents a request that GitHub refused, with a plain sentence that says why as the message, and the error
 * text of GitHub kept apart, for callers that show it as details.
 */
export class GitHubRefusal extends ToolFailure {
	readonly gitHubText: string;

	constructor( message: string, gitHubText: string ) {
		super( message );
		this.name = "GitHubRefusal";
		this.gitHubText = gitHubText;
	}
}

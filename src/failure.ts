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

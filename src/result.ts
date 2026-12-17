/*
 * [Claude] Defines the result of an action, as the tool `multitool` returns it to the client.
 */
import { ToolFailure } from "./failure.ts";

export interface ToolResult {
	[key: string]: unknown;
	content: { type: "text"; text: string }[];
	isError?: boolean;
}

export function success( text: string ): ToolResult {
	return { content: [ { type: "text", text } ] };
}

export function failure( text: string ): ToolResult {
	return { content: [ { type: "text", text } ], isError: true };
}

export function resultText( result: ToolResult ): string {
	return result.content.map( part => part.text ).join( "\n" );
}

/**
 * [Claude] Runs a tool body and turns any failure into an error result, so that the client sees what went wrong
 * instead of a protocol error.
 */
export async function guarded( body: () => Promise<ToolResult> ): Promise<ToolResult> {
	try {
		return await body();
	} catch( error ) {
		if( !( error instanceof ToolFailure ) )
			console.error( error );
		return failure( error instanceof Error ? error.message : String( error ) );
	}
}

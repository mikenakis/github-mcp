/*
 * [Claude] Runs the calls of the action `batch`, which carries the actions that change something, one after another,
 * either while the client waits or in the background.
 */
import { readableDateFromIsoDate } from "./history.ts";
import { guarded, resultText, type ToolResult } from "./result.ts";

export const batchActionName = "batch";

export const maximumBatchCallCount = 20;

/**
 * [Claude] Represents one call of a batch, with its parameters already checked against the schema of its action.
 */
export interface CheckedCall {
	readonly name: string;
	readonly parameters: unknown;
	run(): Promise<ToolResult>;
}

/**
 * [Claude] Represents a batch that runs without waiting, as it is handed to the background; the calls are plain JSON,
 * because the batch is stored until it runs.
 */
export interface PendingBatch {
	clientName: string | undefined;
	calls: { action: string; parameters: unknown }[];
	acceptedAt: string;
}

/**
 * [Claude] Runs batches without waiting, and keeps their failures, and the failures of other work done in the
 * background, until the next call of any action reports them.
 */
export interface BackgroundBatches {
	start( batch: PendingBatch ): Promise<void>;
	/** [Claude] Keeps a failure of work done in the background, for the next call of any action to report. */
	report( failure: string ): Promise<void>;
	/** [Claude] Returns the failures of the work done in the background, each only once. */
	takeFailures(): Promise<string[]>;
}

/**
 * [Claude] Is the background of an installation that cannot run batches without waiting.
 */
export const noBackgroundBatches: BackgroundBatches = {
	start: async () => { throw new Error( "This server cannot run batches without waiting." ); },
	report: async () => {},
	takeFailures: async () => []
};

export interface BatchOutcome {
	text: string;
	isError: boolean;
}

/**
 * [Claude] Runs the calls one after another, and stops at the first that fails, because the calls after it may depend
 * on it; returns the result of each call that ran.
 */
export async function runCalls( calls: readonly CheckedCall[] ): Promise<BatchOutcome> {
	const sections: string[] = [];
	for( let i = 0; i < calls.length; i++ ) {
		const call = calls[i]!;
		const result = await guarded( () => call.run() );
		const failed = result.isError === true;
		sections.push( `=== call ${i + 1} of ${calls.length}: ${call.name}${failed ? " (failed)" : ""}\n${resultText( result )}` );
		if( failed ) {
			let head = `Call ${i + 1} of ${calls.length} (${call.name}) failed.`;
			if( i > 0 )
				head += " The calls before it took effect.";
			if( i + 1 < calls.length )
				head += " The calls after it were not run.";
			return { text: [ head, ...sections ].join( "\n\n" ), isError: true };
		}
	}
	const head = calls.length === 1 ? "The call succeeded." : `All ${calls.length} calls succeeded.`;
	return { text: [ head, ...sections ].join( "\n\n" ), isError: false };
}

/**
 * [Claude] Returns the text with which the next call of any action reports a batch that failed after its call had
 * returned.
 */
export function backgroundFailureText( batch: PendingBatch, outcome: BatchOutcome, timeZone: string ): string {
	return `A batch of ${batch.calls.length} ${batch.calls.length === 1 ? "call" : "calls"} that ` +
		`${batch.clientName ?? "an app"} started without waiting, at ${readableDateFromIsoDate( batch.acceptedAt, timeZone )}, ` +
		`failed:\n\n${outcome.text}`;
}

/**
 * [Claude] Returns the result with the failures of earlier work done in the background before it, so that the client
 * learns of them.
 */
export function withNotices( result: ToolResult, failures: readonly string[] ): ToolResult {
	if( failures.length === 0 )
		return result;
	const notices = failures.map( failure => `NOTICE: ${failure}` ).join( "\n\n" );
	return { ...result, content: [ { type: "text", text: `${notices}\n\n=== the result of this call\n${resultText( result )}` } ] };
}

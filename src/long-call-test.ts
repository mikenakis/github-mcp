/*
 * [Claude] Defines the throwaway long-call test: actions of the tool `github` that find out whether one tool call from
 * voice Claude can stay open for minutes, and whether the user can keep talking while it waits.
 * Every call is logged in one Durable Object, so that the log shows when each wait started, how long the Worker kept
 * it open, and whether it returned.
 */
import * as z from "zod";

export interface LongCallTestEntry {
	at: string;
	call: string;
	event: string;
}

/**
 * [Claude] Represents the log of the long-call test; the Worker uses the Durable Object, the tests an in-memory list.
 */
export interface LongCallTestLog {
	add( call: string, event: string ): Promise<void>;
	list(): Promise<LongCallTestEntry[]>;
}

/**
 * [Claude] Represents what an action can do with the tool call that runs it: learn that the client gave up, and send
 * a progress notification on the response stream of the call.
 */
export interface CallContext {
	signal?: AbortSignal | undefined;
	progress?: ( ( progress: number, total: number, message: string ) => Promise<void> ) | undefined;
}

export function memoryLongCallTestLog(): LongCallTestLog {
	const entries: LongCallTestEntry[] = [];
	return {
		add: async ( call, event ) => { entries.push( { at: new Date().toISOString(), call, event } ); },
		list: async () => [ ...entries ]
	};
}

const tickMilliseconds = 10_000;
const shownHours = 3;

export const waitParameters = z.object( {
	minutes: z.number().min( 0.1 ).max( 60 ).describe( "How long to wait, from 0.1 to 60 minutes." )
} );
export const markParameters = z.object( {
	note: z.string().min( 1 ).describe( "What to write into the log, in the words of the user." )
} );

const timeOfDay = ( time: number ) => new Date( time ).toISOString().slice( 11, 19 ) + " UTC";
const secondsSince = ( start: number ) => Math.round( ( Date.now() - start ) / 1000 );

/**
 * [Claude] Waits for the given minutes in steps of 10 s, logging each step, and returns the result text.
 * When the client hangs up, Cloudflare may stop the Worker without any notice, so the steps in the log just stop;
 * the last one dates the hang-up within 10 s.
 */
export async function longCallWait( log: LongCallTestLog, withHeartbeats: boolean, minutes: number,
	context: CallContext, sleep: ( milliseconds: number ) => Promise<void> = milliseconds =>
		new Promise( resolve => setTimeout( resolve, milliseconds ) ) ): Promise<string> {
	const call = `${withHeartbeats ? "wait_with_heartbeats" : "wait_quietly"} #${crypto.randomUUID().slice( 0, 4 )}`;
	const start = Date.now();
	const end = start + minutes * 60_000;
	const heartbeats = withHeartbeats && context.progress !== undefined;
	await log.add( call, `started, ${minutes} min` + ( withHeartbeats && !heartbeats ?
		", but the client sent no progress token, so no heartbeats can be sent" : "" ) );
	context.signal?.addEventListener( "abort", () => void log.add( call, `client gave up after ${secondsSince( start )} s` ) );
	while( Date.now() < end && context.signal?.aborted !== true ) {
		await sleep( Math.min( tickMilliseconds, end - Date.now() ) );
		await log.add( call, `still waiting, ${secondsSince( start )} s` );
		if( heartbeats )
			await context.progress!( secondsSince( start ), minutes * 60, `still waiting, ${secondsSince( start )} s` )
				.catch( error => log.add( call, `heartbeat failed: ${String( error )}` ) );
	}
	await log.add( call, `returning after ${secondsSince( start )} s` );
	return `Waited ${minutes} minutes: started ${timeOfDay( start )}, returned ${timeOfDay( Date.now() )}.`;
}

export async function longCallMark( log: LongCallTestLog, note: string ): Promise<string> {
	await log.add( `mark #${crypto.randomUUID().slice( 0, 4 )}`, `note: ${note}` );
	return "Marked.";
}

export async function longCallLogText( log: LongCallTestLog ): Promise<string> {
	const cutoff = Date.now() - shownHours * 3600_000;
	const lines = ( await log.list() ).filter( entry => Date.parse( entry.at ) >= cutoff )
		.map( entry => `${timeOfDay( Date.parse( entry.at ) )}  ${entry.call}  ${entry.event}` );
	return lines.length === 0 ? "The test log is empty." : lines.join( "\n" );
}

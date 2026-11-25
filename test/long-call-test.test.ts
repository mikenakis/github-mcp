import { afterEach, describe, expect, test, vi } from "vitest";
import { longCallLogText, longCallMark, longCallWait, memoryLongCallTestLog } from "../src/long-call-test.ts";

describe( "longCallWait", () => {
	afterEach( () => { vi.useRealTimers(); } );

	test( "logs every 10 s, sends a heartbeat at each step, and returns at the end", async () => {
		vi.useFakeTimers( { now: Date.parse( "2026-11-25T10:00:00Z" ), toFake: [ "Date" ] } );
		const sleep = async ( milliseconds: number ) => { vi.setSystemTime( Date.now() + milliseconds ); };
		const log = memoryLongCallTestLog();
		const heartbeats: number[] = [];
		const text = await longCallWait( log, true, 0.5, { progress: async progress => { heartbeats.push( progress ); } }, sleep );
		expect( text ).toBe( "Waited 0.5 minutes: started 10:00:00 UTC, returned 10:00:30 UTC." );
		expect( heartbeats ).toEqual( [ 10, 20, 30 ] );
		await longCallMark( log, "hello" );
		const lines = ( await longCallLogText( log ) ).split( "\n" );
		expect( lines ).toHaveLength( 6 );
		expect( lines[0] ).toContain( "started, 0.5 min" );
		expect( lines[4] ).toContain( "returning after 30 s" );
		expect( lines[5] ).toContain( "note: hello" );
	} );

	test( "says when the client sent no progress token for the heartbeats", async () => {
		const log = memoryLongCallTestLog();
		await longCallWait( log, true, 0.1, {}, async () => { vi.setSystemTime( Date.now() + 6000 ); } );
		expect( await longCallLogText( log ) ).toContain( "no progress token" );
	} );
} );

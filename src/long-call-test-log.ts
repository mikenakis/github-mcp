/*
 * [Claude] Defines the Durable Object that keeps the log of the long-call test (`long-call-test.ts`).
 */
import { DurableObject } from "cloudflare:workers";
import type { LongCallTestEntry, LongCallTestLog } from "./long-call-test.ts";

export class LongCallTestLogObject extends DurableObject implements LongCallTestLog {
	async add( call: string, event: string ): Promise<void> {
		const now = new Date();
		await this.ctx.storage.put( `e:${now.getTime().toString().padStart( 15, "0" )}:${crypto.randomUUID()}`,
			{ at: now.toISOString(), call, event } );
	}

	async list(): Promise<LongCallTestEntry[]> {
		const entries = await this.ctx.storage.list<LongCallTestEntry>( { prefix: "e:", reverse: true, limit: 300 } );
		return [ ...entries.values() ].reverse();
	}
}

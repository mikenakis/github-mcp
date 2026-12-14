/*
 * [Claude] Defines the Durable Object that waits for one run of the move workflow.
 */
import { DurableObject } from "cloudflare:workers";
import type { Environment } from "./environment.ts";
import { GitHubRepository, type Fetcher } from "./github.ts";
import { moveRunOutcome, nudgePathTemplate, waiterKey, type MoveRunOutcome, type MoveRunWaiters } from "./move-workflow.ts";

/**
 * [Claude] Waits for one run of the move workflow, named by `idFromName` with the key of the run.
 * The call of the action waits in `wait`, making no requests to GitHub; a nudge makes the waiter look at the run once,
 * within the invocation of the nudge.
 * A nudge for a run that no call waits for only leaves a mark, which the next `wait` acts on, so that a nudge from a
 * stranger makes no request to GitHub.
 */
export class MoveRunWaiter extends DurableObject<Environment> {
	#waiting: { repository: string; runId: number; authorEmail: string; finish: ( outcome: MoveRunOutcome ) => void } | undefined;
	#nudged = false;

	async wait( repository: string, runId: number, authorEmail: string, milliseconds: number ): Promise<MoveRunOutcome> {
		return await new Promise<MoveRunOutcome>( resolve => {
			const timer = setTimeout( () => finish( { kind: "timeout" } ), milliseconds );
			const finish = ( outcome: MoveRunOutcome ) => {
				clearTimeout( timer );
				this.#waiting = undefined;
				resolve( outcome );
			};
			this.#waiting = { repository, runId, authorEmail, finish };
			if( this.#nudged )
				void this.#check();
		} );
	}

	async nudge(): Promise<void> {
		this.#nudged = true;
		if( this.#waiting !== undefined )
			await this.#check();
	}

	async #check(): Promise<void> {
		const waiting = this.#waiting;
		if( waiting === undefined )
			return;
		this.#nudged = false;
		try {
			const fetcher: Fetcher = ( input, init ) => fetch( input, init );
			const repository = await GitHubRepository.open( this.env.GITHUB_TOKEN, waiting.repository, fetcher );
			const outcome = await moveRunOutcome( repository, waiting.runId, waiting.authorEmail );
			if( outcome !== undefined )
				waiting.finish( outcome );
		} catch( error ) {
			// [Claude] Keep waiting after a failed look, because the next nudge or the timeout still ends the wait.
			console.error( error );
		}
	}
}

/**
 * [Claude] Returns the waiters of the runs of the move workflow, one Durable Object per run.
 */
export function durableMoveRunWaiters( environment: Environment, origin: string ): MoveRunWaiters {
	const waiterOf = ( repository: string, runId: number ) =>
		environment.MOVE_RUN_WAITER.get( environment.MOVE_RUN_WAITER.idFromName( waiterKey( repository, runId ) ) );
	return {
		wait: ( repository, runId, authorEmail, milliseconds ) => waiterOf( repository, runId ).wait( repository, runId, authorEmail, milliseconds ),
		nudgeUrlTemplate: repository => origin + nudgePathTemplate( repository )
	};
}

/**
 * [Claude] Passes a nudge on to the waiter of its run.
 */
export async function nudge( environment: Environment, repository: string, runId: number ): Promise<void> {
	const waiter = environment.MOVE_RUN_WAITER.get( environment.MOVE_RUN_WAITER.idFromName( waiterKey( repository, runId ) ) );
	await waiter.nudge();
}

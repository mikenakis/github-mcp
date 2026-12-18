/*
 * [Claude] Defines the Durable Object that watches one run of the move workflow in the background.
 */
import { DurableObject } from "cloudflare:workers";
import { durableBackgroundBatches } from "./batch-runner.ts";
import { settingsFromEnvironment, type Environment } from "./environment.ts";
import { GitHubRepository, type Fetcher } from "./github.ts";
import { moveRunDeadlineMilliseconds, moveRunOutcome, nudgePathTemplate, unknownOutcomeNotice, waiterKey,
	watchedRunNotice, type MoveRunOutcome, type MoveRunWaiters, type WatchedRun } from "./move-workflow.ts";

const runKey = "run";

/**
 * [Claude] Watches one run of the move workflow, named by `idFromName` with the key of the run, and reports a failed
 * run to the next call of any action.
 * The run is kept in storage until its outcome is known, so that the watcher outlives the call that started the run.
 * A nudge makes the watcher look at the run once, within the invocation of the nudge; an alarm at the deadline looks
 * at it one last time, in case no nudge came.
 * A nudge for a run that is not watched only leaves a mark in memory, which `watch` acts on, so that a nudge from a
 * stranger makes no request to GitHub and stores nothing.
 */
export class MoveRunWaiter extends DurableObject<Environment> {
	#nudged = false;

	async watch( run: WatchedRun ): Promise<void> {
		await this.ctx.storage.put( runKey, run );
		await this.ctx.storage.setAlarm( Date.parse( run.startedAt ) + moveRunDeadlineMilliseconds );
		if( this.#nudged )
			await this.#check( run );
	}

	async nudge(): Promise<void> {
		this.#nudged = true;
		const run = await this.ctx.storage.get<WatchedRun>( runKey );
		if( run !== undefined )
			await this.#check( run );
	}

	override async alarm(): Promise<void> {
		const run = await this.ctx.storage.get<WatchedRun>( runKey );
		if( run === undefined )
			return;
		const timeZone = settingsFromEnvironment( this.env ).timeZone;
		let notice: string | undefined;
		try {
			notice = watchedRunNotice( run, await this.#outcome( run ), timeZone );
		} catch( error ) {
			console.error( error );
			notice = unknownOutcomeNotice( run, error instanceof Error ? error.message : String( error ), timeZone );
		}
		await this.#finish( notice );
	}

	async #check( run: WatchedRun ): Promise<void> {
		this.#nudged = false;
		try {
			const outcome = await this.#outcome( run );
			if( outcome !== undefined )
				await this.#finish( watchedRunNotice( run, outcome, settingsFromEnvironment( this.env ).timeZone ) );
		} catch( error ) {
			// [Claude] Keep watching after a failed look, because the next nudge or the alarm still looks again.
			console.error( error );
		}
	}

	async #outcome( run: WatchedRun ): Promise<MoveRunOutcome | undefined> {
		const fetcher: Fetcher = ( input, init ) => fetch( input, init );
		const repository = await GitHubRepository.open( this.env.GITHUB_TOKEN, run.repository, fetcher );
		return await moveRunOutcome( repository, run.runId );
	}

	/**
	 * [Claude] Stops watching, and hands the notice, if any, to the background of the server, which reports it.
	 * A nudge and the alarm may both learn the outcome, so only the first to remove the run reports it.
	 */
	async #finish( notice: string | undefined ): Promise<void> {
		if( await this.ctx.storage.get( runKey ) === undefined )
			return;
		await this.ctx.storage.delete( runKey );
		await this.ctx.storage.deleteAlarm();
		if( notice !== undefined )
			await durableBackgroundBatches( this.env ).report( notice );
	}
}

/**
 * [Claude] Returns the watchers of the runs of the move workflow, one Durable Object per run.
 */
export function durableMoveRunWaiters( environment: Environment, origin: string ): MoveRunWaiters {
	return {
		watch: run => waiterOf( environment, run.repository, run.runId ).watch( run ),
		nudgeUrlTemplate: repository => origin + nudgePathTemplate( repository )
	};
}

function waiterOf( environment: Environment, repository: string, runId: number ) {
	return environment.MOVE_RUN_WAITER.get( environment.MOVE_RUN_WAITER.idFromName( waiterKey( repository, runId ) ) );
}

/**
 * [Claude] Passes a nudge on to the watcher of its run.
 */
export async function nudge( environment: Environment, repository: string, runId: number ): Promise<void> {
	await waiterOf( environment, repository, runId ).nudge();
}

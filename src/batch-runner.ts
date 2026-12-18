/*
 * [Claude] Defines the Durable Object that runs the batches that were started without waiting, and keeps the failures
 * of the work done in the background.
 */
import { DurableObject } from "cloudflare:workers";
import { backgroundFailureText, runCalls, type BackgroundBatches, type BatchOutcome, type PendingBatch } from "./batch.ts";
import { publicOrigin, settingsFromEnvironment, type Environment } from "./environment.ts";
import { durableMoveRunWaiters } from "./move-run-waiter.ts";
import { durableQueryService } from "./repository-cache.ts";
import { checkedCalls, createActions } from "./tools.ts";

const batchPrefix = "batch:";
const failurePrefix = "failure:";

/**
 * [Claude] Is the most keys that one call of `delete` of the storage of a Durable Object accepts.
 */
const maximumDeletedKeyCount = 128;

/**
 * [Claude] Returns a storage key that sorts in order of time, so that the batches run in the order in which they came.
 */
function timeKey( prefix: string ): string {
	return `${prefix}${Date.now().toString().padStart( 15, "0" )}:${crypto.randomUUID()}`;
}

/**
 * [Claude] Runs the batches that were started without waiting, one after another, in the order in which they came, and
 * keeps their failures, and those of the runs of the move workflow, until the next call of any action takes them; there
 * is one such object for the whole server.
 * The batches run in an alarm, because a Worker may keep working for only a short time after it has answered, while an
 * alarm may run for minutes.
 */
export class BatchRunner extends DurableObject<Environment> {
	async start( batch: PendingBatch ): Promise<void> {
		await this.ctx.storage.put( timeKey( batchPrefix ), batch );
		if( await this.ctx.storage.getAlarm() === null )
			await this.ctx.storage.setAlarm( Date.now() );
	}

	async report( failure: string ): Promise<void> {
		await this.ctx.storage.put( timeKey( failurePrefix ), failure );
	}

	async takeFailures(): Promise<string[]> {
		const failures = await this.ctx.storage.list<string>( { prefix: failurePrefix, limit: maximumDeletedKeyCount } );
		if( failures.size === 0 )
			return [];
		await this.ctx.storage.delete( [ ...failures.keys() ] );
		return [ ...failures.values() ];
	}

	override async alarm(): Promise<void> {
		const next = await this.ctx.storage.list<PendingBatch>( { prefix: batchPrefix, limit: 1 } );
		for( const [ key, batch ] of next ) {
			// [Claude] Remove the batch before running it, because Cloudflare retries an alarm that fails, and a retry must
			// not run the calls of the batch a second time.
			await this.ctx.storage.delete( key );
			const failure = await this.#run( batch );
			if( failure !== undefined )
				await this.ctx.storage.put( timeKey( failurePrefix ), failure );
		}
		// [Claude] Run each batch in an alarm of its own, so that each gets the whole time that an alarm may run.
		if( ( await this.ctx.storage.list( { prefix: batchPrefix, limit: 1 } ) ).size > 0 )
			await this.ctx.storage.setAlarm( Date.now() );
	}

	/**
	 * [Claude] Runs the calls of the batch, and returns the text that reports its failure, or `undefined` if it succeeded.
	 */
	async #run( batch: PendingBatch ): Promise<string | undefined> {
		const settings = settingsFromEnvironment( this.env );
		let outcome: BatchOutcome;
		try {
			const actions = createActions( this.env.GITHUB_TOKEN, ( input, init ) => fetch( input, init ), batch.clientName,
				settings, durableQueryService( this.env ), durableMoveRunWaiters( this.env, publicOrigin( this.env ) ) );
			outcome = await runCalls( checkedCalls( actions, batch.calls ) );
		} catch( error ) {
			console.error( error );
			outcome = { text: error instanceof Error ? error.message : String( error ), isError: true };
		}
		return outcome.isError ? backgroundFailureText( batch, outcome, settings.timeZone ) : undefined;
	}
}

/**
 * [Claude] Returns the background of the server, which is its one `BatchRunner`.
 */
export function durableBackgroundBatches( environment: Environment ): BackgroundBatches {
	const runner = () => environment.BATCH_RUNNER.get( environment.BATCH_RUNNER.idFromName( "batches" ) );
	return {
		start: batch => runner().start( batch ),
		report: failure => runner().report( failure ),
		takeFailures: () => runner().takeFailures()
	};
}

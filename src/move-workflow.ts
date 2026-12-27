/*
 * [Claude] Moves files through the move workflow of a repository, for repositories that need more than a plain move,
 * such as rewriting the links to the moved files.
 * The server starts the workflow and answers at once, while a watcher of the run waits for it in the background; the
 * last job of the workflow calls the nudge address of the run, which makes the watcher look at the run once, so that
 * the server needs no timed polling.
 * A run that fails, or that has not finished by the deadline, is reported to the next call of any action.
 */
import { ToolFailure } from "./failure.ts";
import type { CommitDescription, GitHubRepository, WorkflowJob } from "./github.ts";
import { readableDateFromIsoDate } from "./history.ts";
import type { Move } from "./moves.ts";
import { stepLogLines } from "./workflows.ts";

/**
 * [Claude] Each failed job costs two requests for its log, and a Worker on the Workers Free plan may make at most 50
 * requests per invocation, so the report of a failed move shows the logs of at most this many failed jobs.
 */
const maximumLoggedJobCount = 5;

/**
 * [Claude] Is the file name of the move workflow; a repository with `.github/workflows/github-mcp-move.yml` gets its
 * moves made by that workflow.
 */
export const moveWorkflowFile = "github-mcp-move.yml";

/**
 * [Claude] Is the name of the job of the move workflow that calls the nudge address; every other job does the move.
 */
export const nudgeJobName = "nudge";

/**
 * [Claude] Is how long after its start the watcher of a run looks at it one last time, and reports it as unfinished if
 * it has not finished by then.
 */
export const moveRunDeadlineMilliseconds = 210_000;

/**
 * [Claude] GitHub accepts at most 65535 characters of inputs for a workflow, so the moves, which are one of the
 * inputs, are kept well below that.
 */
const maximumMovesCharacters = 50_000;

const logLineCount = 50;

/** [Claude] Represents what the server knows about a run of the move workflow that has finished. */
export type MoveRunOutcome = { text: string; isError: boolean };

/**
 * [Claude] Represents a run of the move workflow that a watcher waits for, with what its report needs.
 */
export interface WatchedRun {
	repository: string;
	runId: number;
	runUrl: string;
	clientName: string | undefined;
	startedAt: string;
}

/**
 * [Claude] Watches runs of the move workflow in the background; the server keeps one watcher per run.
 */
export interface MoveRunWaiters {
	watch( run: WatchedRun ): Promise<void>;
	/**
	 * [Claude] Returns the nudge address of the runs of the repository, with `{run}` in place of the run id, because a
	 * run learns its own id only once it runs.
	 */
	nudgeUrlTemplate( repository: string ): string;
}

const nudgePathPattern = /^\/nudge\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/(\d+)$/;

/** [Claude] Returns the path of the nudge address of the runs of the repository, with `{run}` for the run id. */
export function nudgePathTemplate( repository: string ): string {
	return `/nudge/${repository}/{run}`;
}

/** [Claude] Returns the repository and run that a nudge address names, or `undefined` for any other path. */
export function parseNudgePath( path: string ): { repository: string; runId: number } | undefined {
	const match = nudgePathPattern.exec( path );
	return match === null ? undefined : { repository: `${match[1]}/${match[2]}`, runId: Number( match[3] ) };
}

/** [Claude] Returns the key of the watcher of a run, which names its Durable Object. */
export function waiterKey( repository: string, runId: number ): string {
	return `${repository.toLowerCase()}#${runId}`;
}

/**
 * [Claude] Starts the move workflow with the moves, hands the run to its watcher, and returns the report, without
 * waiting for the run.
 */
export async function moveThroughWorkflow( repository: GitHubRepository, fullName: string, moves: readonly Move[],
	commit: CommitDescription, clientName: string | undefined, waiters: MoveRunWaiters ): Promise<string> {
	const movesText = JSON.stringify( moves.map( move => ( { from: move.from, to: move.to } ) ) );
	if( movesText.length > maximumMovesCharacters )
		throw new ToolFailure( `The moves take ${movesText.length} characters, more than the ${maximumMovesCharacters} that ` +
			"one run of the move workflow accepts; split them into several calls." );
	const startedAt = new Date().toISOString();
	const run = await repository.dispatchWorkflow( moveWorkflowFile, {
		moves: movesText,
		message: commit.message,
		author_name: commit.author.name,
		author_email: commit.author.email,
		nudge_url: waiters.nudgeUrlTemplate( fullName )
	} );
	await waiters.watch( { repository: fullName, runId: run.id, runUrl: run.url, clientName, startedAt } );
	return `Started the move workflow "${moveWorkflowFile}", which makes the moves in a commit of its own once it has ` +
		"run; until then, the files are still at their old paths. If the run fails, the answer to a later call of any " +
		`action begins with a line "NOTICE:" that tells of the failure.\nThe run: ${run.url}`;
}

/**
 * [Claude] Returns the text with which the next call of any action reports a watched run, or `undefined` for a run that
 * succeeded, which needs no report; an `undefined` outcome means that the run had not finished by the deadline.
 */
export function watchedRunNotice( run: WatchedRun, outcome: MoveRunOutcome | undefined, timeZone: string ): string | undefined {
	if( outcome !== undefined && !outcome.isError )
		return undefined;
	const head = `A move that ${run.clientName ?? "an app"} started in "${run.repository}" at ` +
		`${readableDateFromIsoDate( run.startedAt, timeZone )}, through the move workflow "${moveWorkflowFile}",`;
	if( outcome === undefined )
		return `${head} did not finish within ${moveRunDeadlineMilliseconds / 1000} seconds; it may still finish. Look at ` +
			`its run ${run.runId} with show_workflow_run, or at ${run.runUrl}`;
	return `${head} failed:\n\n${outcome.text}\nThe run: ${run.runUrl}`;
}

/**
 * [Claude] Returns the text with which the next call of any action reports a watched run whose outcome the server could
 * not learn.
 */
export function unknownOutcomeNotice( run: WatchedRun, reason: string, timeZone: string ): string {
	return `The server could not learn the outcome of a move that ${run.clientName ?? "an app"} started in ` +
		`"${run.repository}" at ${readableDateFromIsoDate( run.startedAt, timeZone )}, through the move workflow ` +
		`"${moveWorkflowFile}": ${reason}. Look at its run ${run.runId} with show_workflow_run, or at ${run.runUrl}`;
}

/**
 * [Claude] Returns the outcome of the run once every job but the nudge job has completed, or `undefined` while one has
 * not.
 * A failed job gets the end of the log of its failed step.
 */
export async function moveRunOutcome( repository: GitHubRepository, runId: number ): Promise<MoveRunOutcome | undefined> {
	const jobs = ( await repository.listRunJobs( runId ) ).filter( job => job.name !== nudgeJobName );
	if( jobs.length === 0 || jobs.some( job => job.status !== "completed" ) )
		return undefined;
	const failed = jobs.filter( job => job.conclusion !== "success" );
	if( failed.length === 0 )
		return { text: `The move workflow "${moveWorkflowFile}" made the move.`, isError: false };
	const logged = failed.filter( job => job.conclusion === "failure" ).slice( 0, maximumLoggedJobCount );
	const logs = new Map( await Promise.all( logged.map( async job => [ job.id, await repository.readJobLog( job.id ) ] as const ) ) );
	return { text: failureReport( failed, logs ), isError: true };
}

export function failureReport( failed: readonly WorkflowJob[], logs: ReadonlyMap<number, string> ): string {
	const lines = [ `The move workflow "${moveWorkflowFile}" failed, so nothing was moved.` ];
	for( const job of failed ) {
		lines.push( "", `Job "${job.name}": ${job.conclusion ?? "unknown"}` );
		const failedStep = job.steps.find( step => step.conclusion === "failure" );
		if( failedStep !== undefined )
			lines.push( `Failed step ${failedStep.number}: "${failedStep.name}"` );
		const log = logs.get( job.id );
		if( log === undefined || failedStep === undefined )
			continue;
		const stepLines = stepLogLines( log, failedStep );
		const tail = stepLines.slice( -logLineCount );
		lines.push( `Last ${tail.length} of ${stepLines.length} lines of its log:`, ...tail );
	}
	return lines.join( "\n" );
}

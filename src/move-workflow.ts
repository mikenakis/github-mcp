/*
 * [Claude] Moves files through the move workflow of a repository, for repositories that need more than a plain move,
 * such as rewriting the links to the moved files.
 * The server starts the workflow and waits; the last job of the workflow calls the nudge address of the run, which
 * makes the server look at the run once, so that the server needs no timed polling.
 */
import { ToolFailure } from "./failure.ts";
import type { Commit, CommitDescription, GitHubRepository, WorkflowJob } from "./github.ts";
import type { Move } from "./moves.ts";
import { maximumLoggedJobCount, stepLogLines } from "./workflows.ts";

/**
 * [Claude] Is the file name of the move workflow; a repository with `.github/workflows/github-mcp-move.yml` gets its
 * moves made by that workflow.
 */
export const moveWorkflowFile = "github-mcp-move.yml";

/**
 * [Claude] Is the name of the job of the move workflow that calls the nudge address; every other job does the move.
 */
export const nudgeJobName = "nudge";

/** [Claude] Is how long the server waits for the move workflow before it gives up. */
export const moveWaitMilliseconds = 210_000;

/**
 * [Claude] GitHub accepts at most 65535 characters of inputs for a workflow, so the moves, which are one of the
 * inputs, are kept well below that.
 */
const maximumMovesCharacters = 50_000;

const logLineCount = 50;

/** [Claude] Represents what the server knows about a run of the move workflow once it stops waiting for it. */
export type MoveRunOutcome = { kind: "finished"; text: string; isError: boolean } | { kind: "timeout" };

/**
 * [Claude] Waits for runs of the move workflow; the server keeps one waiter per run.
 */
export interface MoveRunWaiters {
	wait( repository: string, runId: number, authorEmail: string, milliseconds: number ): Promise<MoveRunOutcome>;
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

/** [Claude] Returns the key of the waiter of a run, which names its Durable Object. */
export function waiterKey( repository: string, runId: number ): string {
	return `${repository.toLowerCase()}#${runId}`;
}

/**
 * [Claude] Starts the move workflow with the moves and waits for it, and returns the report.
 */
export async function moveThroughWorkflow( repository: GitHubRepository, fullName: string, moves: readonly Move[],
	commit: CommitDescription, waiters: MoveRunWaiters ): Promise<{ text: string; isError: boolean }> {
	const movesText = JSON.stringify( moves.map( move => ( { from: move.from, to: move.to } ) ) );
	if( movesText.length > maximumMovesCharacters )
		throw new ToolFailure( `The moves take ${movesText.length} characters, more than the ${maximumMovesCharacters} that ` +
			"one run of the move workflow accepts; split them into several calls." );
	const run = await repository.dispatchWorkflow( moveWorkflowFile, {
		moves: movesText,
		message: commit.message,
		author_name: commit.author.name,
		author_email: commit.author.email,
		nudge_url: waiters.nudgeUrlTemplate( fullName )
	} );
	const outcome = await waiters.wait( fullName, run.id, commit.author.email, moveWaitMilliseconds );
	if( outcome.kind === "finished" )
		return { text: `${outcome.text}\nThe run: ${run.url}`, isError: outcome.isError };
	return { text: `The move workflow "${moveWorkflowFile}" did not finish within ${moveWaitMilliseconds / 1000} seconds; ` +
		`it may still finish. Look at its run ${run.id} with show_workflow_run, or at ${run.url}`, isError: true };
}

/**
 * [Claude] Returns the outcome of the run once every job but the nudge job has completed, or `undefined` while one has
 * not.
 * A failed job gets the end of the log of its failed step.
 */
export async function moveRunOutcome( repository: GitHubRepository, runId: number, authorEmail: string ): Promise<MoveRunOutcome | undefined> {
	const jobs = ( await repository.listRunJobs( runId ) ).filter( job => job.name !== nudgeJobName );
	if( jobs.length === 0 || jobs.some( job => job.status !== "completed" ) )
		return undefined;
	const failed = jobs.filter( job => job.conclusion !== "success" );
	if( failed.length === 0 )
		return { kind: "finished", text: successReport( await repository.readBranchHead(), authorEmail ), isError: false };
	const logged = failed.filter( job => job.conclusion === "failure" ).slice( 0, maximumLoggedJobCount );
	const logs = new Map( await Promise.all( logged.map( async job => [ job.id, await repository.readJobLog( job.id ) ] as const ) ) );
	return { kind: "finished", text: failureReport( failed, logs ), isError: true };
}

/**
 * [Claude] GitHub lists at most this many files of a commit in one response, so counts that reach it are shown as
 * lower bounds.
 */
const listedCommitFileLimit = 300;

/**
 * [Claude] Returns the report of a move that the workflow made.
 * The commit is the latest of the branch, which is the commit of the workflow unless another commit landed right
 * after it; the message of the commit of the workflow names the app in its `Co-Authored-By:` line, which tells them
 * apart.
 */
export function successReport( head: Commit, authorEmail: string ): string {
	const lines = [ `The move workflow "${moveWorkflowFile}" made the move.` ];
	if( !head.message.includes( `<${authorEmail}>` ) ) {
		lines.push( "Its commit is not the latest of the branch; look for it with list_commits." );
		return lines.join( "\n" );
	}
	const moved = head.files.filter( file => file.status === "renamed" ).length;
	const edited = head.files.filter( file => file.status === "modified" || file.status === "renamed" && ( file.patch ?? "" ) !== "" ).length;
	const bound = head.files.length >= listedCommitFileLimit ? "at least " : "";
	lines.push( `Commit ${head.id.slice( 0, 7 )}: ${bound}${moved} files moved, ${bound}${edited} files edited.` );
	return lines.join( "\n" );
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

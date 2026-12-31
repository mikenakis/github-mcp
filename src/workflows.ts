/*
 * [Claude] Turns GitHub Actions runs, and repository lists, into the short texts that the actions return.
 */
import { GitHubRefusal, ToolFailure } from "./failure.ts";
import type { RepositorySummary, StartedRun, WorkflowJob, WorkflowRun, WorkflowStep } from "./github.ts";
import { readableDateFromIsoDate } from "./history.ts";

/** [Claude] GitHub lists at most 100 runs per page. */
export const maximumRunCount = 100;
export const logLineCount = 5_000;

/**
 * [Claude] Each job costs three requests to GitHub, one for its steps and two for its log, and a Worker on the Workers
 * Free plan may make at most 50 requests per invocation, so `show_job_logs` takes at most this many jobs.
 */
export const maximumLoggedJobCount = 16;

function outcome( status: string, conclusion: string | undefined ): string {
	if( status !== "completed" )
		return status.replaceAll( "_", " " );
	switch( conclusion ) {
		case "success": return "passed";
		case "failure": return "failed";
		case undefined: return "completed";
		default: return conclusion.replaceAll( "_", " " );
	}
}

export function runListing( runs: readonly WorkflowRun[], timeZone: string ): string {
	return runs.map( run => `${run.id}: ${run.workflowName}, "${run.title}", branch ${run.branch}, ` +
		`${outcome( run.status, run.conclusion )}, ${readableDateFromIsoDate( run.createdAt, timeZone )}` ).join( "\n" );
}

const timestampPattern = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) ?/;

/**
 * [Claude] Returns the lines of the job log that the step wrote, without their timestamps.
 * GitHub gives the start and end of a step to the second, while every line of the log starts with its own time, so the
 * lines of a step are first taken from the second it started up to the end of the second it ended.
 * Those seconds also hold lines of the steps before and after, so the lines are then cut to start at the line
 * "##[group]<name of the step>", with which GitHub opens a step, and to end at the line
 * "##[error]Process completed with exit code", with which GitHub closes a failed step, or else before the line
 * "Post job cleanup.", with which GitHub opens a cleanup step.
 */
export function stepLogLines( log: string, step: WorkflowStep ): string[] {
	if( step.startedAt === undefined || step.completedAt === undefined )
		return [];
	const start = Math.floor( Date.parse( step.startedAt ) / 1000 ) * 1000;
	const end = Math.floor( Date.parse( step.completedAt ) / 1000 ) * 1000 + 1000;
	let lines: string[] = [];
	for( const line of log.split( /\r?\n/ ) ) {
		const match = timestampPattern.exec( line );
		if( match === null )
			continue;
		const time = Date.parse( match[1]! );
		if( time >= start && time < end )
			lines.push( line.slice( match[0].length ) );
	}
	const opening = lines.indexOf( `##[group]${step.name}` );
	if( opening !== -1 )
		lines = lines.slice( opening );
	const closing = lines.findIndex( line => line.startsWith( "##[error]Process completed with exit code" ) );
	if( closing !== -1 )
		return lines.slice( 0, closing + 1 );
	const cleanup = lines.indexOf( "Post job cleanup." );
	return cleanup === -1 ? lines : lines.slice( 0, cleanup );
}

function logLines( log: string ): string[] {
	return log.split( /\r?\n/ ).map( line => line.replace( timestampPattern, "" ) );
}

/**
 * [Claude] Returns the last `lineCount` lines of the log of the failed step of the job, or of the whole job when no
 * step has failed or the step wrote nothing, after a line that says what they are.
 */
export function jobLogTail( job: WorkflowJob, log: string, lineCount: number ): string[] {
	const failedStep = job.steps.find( step => step.conclusion === "failure" );
	const stepLines = failedStep === undefined ? [] : stepLogLines( log, failedStep );
	const shown = stepLines.length > 0 ? stepLines : logLines( log );
	const tail = shown.slice( -lineCount );
	const source = stepLines.length > 0 ? `the step "${failedStep!.name}"` : "the job";
	return [ `Last ${tail.length} of ${shown.length} lines of the log of ${source}:`, ...tail ];
}

/**
 * [Claude] Returns, for each job, its id, name and outcome, then the last `lineCount` lines of the log of its failed
 * step, as `jobLogTail` picks them.
 */
export function jobLogs( jobs: readonly { job: WorkflowJob; log: string }[], lineCount: number ): string {
	return jobs.map( ( { job, log } ) =>
		[ `Job ${job.id}, "${job.name}": ${outcome( job.status, job.conclusion )}`, ...jobLogTail( job, log, lineCount ) ].join( "\n" ) )
		.join( "\n\n" );
}

/**
 * [Claude] Returns the run, and for each of the given jobs its id, its outcome and its failed steps.
 */
export function runDetail( run: WorkflowRun, jobs: readonly WorkflowJob[], timeZone: string ): string {
	const lines = [
		`Run ${run.id}: ${run.workflowName}, "${run.title}"`,
		`Outcome: ${outcome( run.status, run.conclusion )}`,
		`Branch: ${run.branch}, commit ${run.commit.slice( 0, 7 )}, started by ${run.event}${run.attempt > 1 ? `, attempt ${run.attempt}` : ""}`,
		`Started: ${readableDateFromIsoDate( run.createdAt, timeZone )}; last updated: ${readableDateFromIsoDate( run.updatedAt, timeZone )}`,
		`On GitHub: ${run.url}`
	];
	for( const job of jobs ) {
		lines.push( "", `Job ${job.id}, "${job.name}": ${outcome( job.status, job.conclusion )}` );
		for( const step of job.steps.filter( step => step.conclusion === "failure" ) )
			lines.push( `Failed step ${step.number}: "${step.name}"` );
	}
	return lines.join( "\n" );
}

/**
 * [Claude] Returns the repositories, one per line with its facts, in the order given.
 */
export function repositoryListing( repositories: readonly RepositorySummary[], timeZone: string ): string {
	if( repositories.length === 0 )
		return "No repositories found.";
	const lines = repositories.map( repository => {
		const facts = [ repository.isPrivate ? "private" : "public", `default branch ${repository.defaultBranch}`,
			repository.pushedAt === undefined ? "never pushed" : `last push ${readableDateFromIsoDate( repository.pushedAt, timeZone )}` ];
		if( repository.isArchived )
			facts.push( "archived" );
		if( repository.isFork )
			facts.push( "fork" );
		const description = repository.description === undefined || repository.description.trim() === "" ? "" : `: ${repository.description.trim()}`;
		return `${repository.fullName} (${facts.join( ", " )})${description}`;
	} );
	return [ `${repositories.length} ${repositories.length === 1 ? "repository" : "repositories"}:`, ...lines ].join( "\n" );
}

/**
 * [Claude] Returns the answer of `start_workflow` for a run that it started.
 * The answer ends with a reminder to check the outcome, because the server does not watch the run, so nobody learns of
 * a failure unless the caller asks.
 */
export function startedRunText( fileName: string, repository: string, branch: string, run: StartedRun ): string {
	return `Started the workflow "${fileName}" of "${repository}" on the branch "${branch}": run ${run.id}, ${run.url}\n\n` +
		`REMINDER: this answer does not tell whether the run succeeds. Check the outcome of run ${run.id} later, with ` +
		"show_workflow_run, and remind the user of it.";
}

/**
 * [Claude] Returns the answer of `start_workflow` for a workflow that could not be started: a plain sentence with the
 * cause, then the error text of GitHub word for word, when there is one, as details for the caller only.
 */
export function workflowStartFailureText( fileName: string, repository: string, error: unknown ): string {
	const head = `The workflow "${fileName}" of "${repository}" was not started.`;
	if( error instanceof GitHubRefusal )
		return `${head} ${error.message}\n\nDetails, only for working out the cause when the sentence above does not make ` +
			`it clear, not for reading out to the user; the error message of GitHub, word for word:\n${error.gitHubText}`;
	if( error instanceof ToolFailure )
		return `${head} ${error.message}`;
	return `${head} An unexpected error happened.\n\nDetails, only for working out the cause, not for reading out to ` +
		`the user; the error message, word for word:\n${error instanceof Error ? error.message : String( error )}`;
}

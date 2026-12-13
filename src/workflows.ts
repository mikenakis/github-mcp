/*
 * [Claude] Turns GitHub Actions runs, and repository lists, into the short texts that the actions return.
 */
import type { RepositorySummary, WorkflowJob, WorkflowRun, WorkflowStep } from "./github.ts";
import { readableDateFromIsoDate } from "./history.ts";

export const defaultRunCount = 10;
export const maximumRunCount = 50;
export const defaultLogLineCount = 50;
export const maximumLogLineCount = 500;

/**
 * [Claude] Each failed job costs two requests for its log, and a Worker on the Workers Free plan may make at most 50
 * requests per invocation, so the logs of at most this many failed jobs are shown.
 */
export const maximumLoggedJobCount = 5;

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
 * [Claude] Returns the run, its jobs and their outcomes, and for each failed job with a log in `logs` the last
 * `lineCount` lines of the log of its failed step, or of the whole job when no step has failed or the step wrote
 * nothing.
 */
export function runDetail( run: WorkflowRun, jobs: readonly WorkflowJob[], logs: ReadonlyMap<number, string>, lineCount: number,
	timeZone: string ): string {
	const lines = [
		`Run ${run.id}: ${run.workflowName}, "${run.title}"`,
		`Outcome: ${outcome( run.status, run.conclusion )}`,
		`Branch: ${run.branch}, commit ${run.commit.slice( 0, 7 )}, started by ${run.event}${run.attempt > 1 ? `, attempt ${run.attempt}` : ""}`,
		`Started: ${readableDateFromIsoDate( run.createdAt, timeZone )}; last updated: ${readableDateFromIsoDate( run.updatedAt, timeZone )}`,
		`On GitHub: ${run.url}`
	];
	for( const job of jobs ) {
		lines.push( "", `Job "${job.name}": ${outcome( job.status, job.conclusion )}` );
		const failedSteps = job.steps.filter( step => step.conclusion === "failure" );
		for( const step of failedSteps )
			lines.push( `Failed step ${step.number}: "${step.name}"` );
		const log = logs.get( job.id );
		if( log === undefined )
			continue;
		const failedStep = failedSteps[0];
		const stepLines = failedStep === undefined ? [] : stepLogLines( log, failedStep );
		const shown = stepLines.length > 0 ? stepLines : logLines( log );
		const tail = shown.slice( -lineCount );
		const source = stepLines.length > 0 ? `the step "${failedStep!.name}"` : "the job";
		lines.push( `Last ${tail.length} of ${shown.length} lines of the log of ${source}:`, ...tail );
	}
	return lines.join( "\n" );
}

export type RepositoryVisibility = "all" | "public" | "private";
export type RepositorySort = "name" | "pushed";

export function repositoryListing( repositories: readonly RepositorySummary[], visibility: RepositoryVisibility,
	name: string | undefined, sort: RepositorySort, timeZone: string ): string {
	const fragment = ( name ?? "" ).trim().toLowerCase();
	const kept = repositories
		.filter( repository => visibility === "all" || repository.isPrivate === ( visibility === "private" ) )
		.filter( repository => fragment === "" || repository.fullName.slice( repository.fullName.indexOf( "/" ) + 1 ).toLowerCase().includes( fragment ) );
	kept.sort( sort === "name"
		? ( a, b ) => a.fullName.toLowerCase().localeCompare( b.fullName.toLowerCase() )
		: ( a, b ) => ( b.pushedAt ?? "" ).localeCompare( a.pushedAt ?? "" ) );
	if( kept.length === 0 )
		return "No repositories found.";
	const lines = kept.map( repository => {
		const facts = [ repository.isPrivate ? "private" : "public", `default branch ${repository.defaultBranch}`,
			repository.pushedAt === undefined ? "never pushed" : `last push ${readableDateFromIsoDate( repository.pushedAt, timeZone )}` ];
		if( repository.isArchived )
			facts.push( "archived" );
		if( repository.isFork )
			facts.push( "fork" );
		const description = repository.description === undefined || repository.description.trim() === "" ? "" : `: ${repository.description.trim()}`;
		return `${repository.fullName} (${facts.join( ", " )})${description}`;
	} );
	return [ `${kept.length} ${kept.length === 1 ? "repository" : "repositories"}:`, ...lines ].join( "\n" );
}

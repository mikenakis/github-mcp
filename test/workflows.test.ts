import { describe, expect, test } from "vitest";
import type { RepositorySummary, WorkflowJob, WorkflowRun } from "../src/github.ts";
import { repositoryListing, runDetail, runListing, stepLogLines } from "../src/workflows.ts";

const run: WorkflowRun = {
	id: 7, workflowName: "CI", title: "Fix the build", branch: "master", event: "push", status: "completed",
	conclusion: "failure", commit: "abcdef1234", createdAt: "2026-12-10T09:00:00Z", updatedAt: "2026-12-10T09:05:00Z",
	attempt: 1, url: "https://github.com/owner/x/actions/runs/7"
};

const log = [
	"2026-12-10T09:01:00.1000000Z checking out",
	"2026-12-10T09:01:02.0000000Z checked out",
	"2026-12-10T09:01:02.1000000Z ##[group]Build",
	"2026-12-10T09:01:02.2000000Z dotnet build",
	"2026-12-10T09:01:03.5000000Z error CS1002: ; expected",
	"2026-12-10T09:01:04.0000000Z ##[error]Process completed with exit code 1.",
	"2026-12-10T09:01:04.2000000Z Post job cleanup."
].join( "\n" );

const job: WorkflowJob = {
	id: 42, name: "build", status: "completed", conclusion: "failure", steps: [
		{ number: 1, name: "Checkout", status: "completed", conclusion: "success", startedAt: "2026-12-10T09:01:00Z", completedAt: "2026-12-10T09:01:01Z" },
		{ number: 2, name: "Build", status: "completed", conclusion: "failure", startedAt: "2026-12-10T09:01:02Z", completedAt: "2026-12-10T09:01:04Z" },
		{ number: 3, name: "Cleanup", status: "completed", conclusion: "success", startedAt: "2026-12-10T09:01:05Z", completedAt: "2026-12-10T09:01:05Z" }
	]
};

describe( "workflow runs", () => {
	test( "lists runs with their outcome in words and the date in local time", () => {
		expect( runListing( [ run, { ...run, id: 8, status: "in_progress", conclusion: undefined } ], "UTC" ) ).toBe(
			"7: CI, \"Fix the build\", branch master, failed, 2026-12-10 09:00 UTC\n" +
			"8: CI, \"Fix the build\", branch master, in progress, 2026-12-10 09:00 UTC" );
	} );

	test( "takes the lines of a step by their timestamps", () => {
		expect( stepLogLines( log, job.steps[1]! ) ).toEqual( [ "##[group]Build", "dotnet build", "error CS1002: ; expected",
			"##[error]Process completed with exit code 1." ] );
	} );

	test( "shows the last lines of the log of the failed step", () => {
		const text = runDetail( run, [ job ], new Map( [ [ 42, log ] ] ), 2, "UTC" );
		expect( text ).toContain( "Outcome: failed" );
		expect( text ).toContain( "Job \"build\": failed\nFailed step 2: \"Build\"" );
		expect( text ).toContain( "Last 2 of 4 lines of the log of the step \"Build\":\nerror CS1002: ; expected\n" +
			"##[error]Process completed with exit code 1." );
		expect( text ).not.toContain( "Post job cleanup" );
	} );

	test( "falls back to the end of the job log when no step failed", () => {
		const text = runDetail( run, [ { ...job, steps: [] } ], new Map( [ [ 42, log ] ] ), 1, "UTC" );
		expect( text ).toContain( "Last 1 of 7 lines of the log of the job:\nPost job cleanup." );
	} );
} );

describe( "repositoryListing", () => {
	const repositories: RepositorySummary[] = [
		{ fullName: "owner/Beta", isPrivate: false, description: "Second", defaultBranch: "main", pushedAt: "2026-12-01T10:00:00Z", isArchived: false, isFork: true },
		{ fullName: "owner/alpha", isPrivate: true, description: undefined, defaultBranch: "master", pushedAt: "2026-12-09T10:00:00Z", isArchived: true, isFork: false },
		{ fullName: "owner/gamma-beta", isPrivate: true, description: "", defaultBranch: "master", pushedAt: undefined, isArchived: false, isFork: false }
	];

	test( "sorts by last push by default, newest first, with the facts of each", () => {
		expect( repositoryListing( repositories, "all", undefined, "pushed", "UTC" ) ).toBe( "3 repositories:\n" +
			"owner/alpha (private, default branch master, last push 2026-12-09 10:00 UTC, archived)\n" +
			"owner/Beta (public, default branch main, last push 2026-12-01 10:00 UTC, fork): Second\n" +
			"owner/gamma-beta (private, default branch master, never pushed)" );
	} );

	test( "filters by visibility and by part of the name, ignoring case, and sorts by name", () => {
		expect( repositoryListing( repositories, "private", "BETA", "name", "UTC" ) ).toBe( "1 repository:\n" +
			"owner/gamma-beta (private, default branch master, never pushed)" );
		expect( repositoryListing( repositories, "all", "beta", "name", "UTC" ).split( "\n" ).slice( 1 ).map( line => line.split( " " )[0] ) )
			.toEqual( [ "owner/Beta", "owner/gamma-beta" ] );
		expect( repositoryListing( repositories, "public", "alpha", "name", "UTC" ) ).toBe( "No repositories found." );
	} );
} );

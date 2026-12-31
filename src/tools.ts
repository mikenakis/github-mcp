import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { batchActionName, maximumBatchCallCount, noBackgroundBatches, runCalls, withNotices, type BackgroundBatches,
	type CheckedCall } from "./batch.ts";
import type { Settings } from "./environment.ts";
import { ToolFailure } from "./failure.ts";
import { fieldQueryProblem, fieldTests, type FieldQuery } from "./field-search.ts";
import { listing, maximumListingBytes, maximumOperationCount, maximumReadBytes, maximumWriteBytes, readFiles, readFolder, writeFiles, type FileOperation } from "./files.ts";
import { createRepository, GitHubRepository, listRepositories, listRepositoryPage, maximumCommitCount, maximumFilesCommitCount,
	maximumRepositoryCount, type CommitDescription, type Fetcher, type TreeChange } from "./github.ts";
import { commitDetail, commitListing } from "./history.ts";
import { serverIcons } from "./landing-page.ts";
import { moveThroughWorkflow, moveWorkflowFile, type MoveRunWaiters } from "./move-workflow.ts";
import { plannedRelocations, type Move } from "./moves.ts";
import { countByNameResult, findByNameResult, globRegex, isGlob } from "./name-search.ts";
import { localQueryService, type NewBlob, type QueryRequest, type QueryService } from "./queries.ts";
import { maximumLineLength, maximumLineMatchCount, maximumPathMatchCount } from "./search.ts";
import { failure, guarded, success, type ToolResult } from "./result.ts";
import { commitFromMessage, repositoryPathFromUserPath } from "./text.ts";
import { jobLogs, logLineCount, maximumLoggedJobCount, maximumRunCount, repositoryListing, runDetail, runListing, startedRunText,
	workflowStartFailureText } from "./workflows.ts";

export type { ToolResult } from "./result.ts";

const repositoryField = z.string().min( 1 ).describe( "The GitHub repository, as owner/name, e.g. " +
	"\"octocat/hello-world\". The action works on its default branch." );
const pathField = z.string().describe( "Path of the file, relative to the root of the repository, e.g. \"docs/notes.md\"." );
const messageField = z.string().describe( "A one-line commit message saying what changed." );
const versionField = z.string().min( 1 );
const optionalVersionField = versionField.optional().describe( "The version of the file that read_file, read_files or " +
	"read_folder returned, to make sure that the file has not changed since; omit to edit the file as it is now." );
const maximumMoveCount = 200;
const maximumListedFileCount = 30;

/**
 * [Claude] Returns the result with a line at the top that names the next page, when there is one.
 */
function withNextPage( result: string, hasNextPage: boolean, page: number, what: string ): string {
	return hasNextPage ? `MORE: page ${page + 1} lists the next ${what}.\n\n${result}` : result;
}

function optionalRepositoryPath( userPath: string | undefined ): string | undefined {
	return userPath === undefined || userPath.trim() === "" ? undefined : repositoryPathFromUserPath( userPath );
}

/**
 * [Claude] Applies the moves in one commit, changing nothing else, and returns the report.
 * [Claude] The blobs keep their SHAs, so the cache of the repository already holds them.
 */
export async function moveAndCommit( repository: GitHubRepository, moves: Move[], commit: CommitDescription ): Promise<ToolResult> {
	const snapshot = await repository.snapshot();
	for( const move of moves )
		for( const other of snapshot.otherPaths )
			if( other === move.from || other.startsWith( move.from + "/" ) )
				throw new ToolFailure( `"${other}" is a submodule or link, which this server cannot move.` );
	const relocated = plannedRelocations( snapshot.files.map( file => file.path ), moves );

	// [Claude] Key the changes by path, so that a path vacated by one move and taken by another gets only the new entry.
	const files = new Map( snapshot.files.map( file => [ file.path, file ] ) );
	const changes = new Map<string, TreeChange>();
	for( const { from } of relocated )
		changes.set( from, { path: from, mode: files.get( from )!.mode, sha: null } );
	for( const { from, to } of relocated ) {
		const file = files.get( from )!;
		changes.set( to, { path: to, mode: file.mode, sha: file.sha } );
	}
	await repository.commitChanges( snapshot.commit, snapshot.tree, [ ...changes.values() ], commit );

	const lines = [ `Moved ${relocated.length} files in one commit; links to them were not changed.` ];
	if( relocated.length <= maximumListedFileCount )
		lines.push( "", "Moved:", ...relocated.map( ( { from, to } ) => `${from} → ${to}` ) );
	return success( lines.join( "\n" ) );
}

/**
 * [Claude] Represents one action of the tool `multitool`: what `list_actions` says about it, the parameters it accepts,
 * and the code that runs it.
 */
export interface Action {
	name: string;
	description: string;
	parameters: z.ZodObject;
	/**
	 * [Claude] Is true for an action that changes something, which runs only as a call of the action `batch`, so that
	 * the client always has the choice not to wait for it.
	 */
	changes: boolean;
	run( parameters: unknown ): Promise<ToolResult>;
}

function action<S extends z.ZodObject>( name: string, description: string, parameters: S,
	run: ( parameters: z.infer<S> ) => Promise<ToolResult> ): Action {
	return { name, description, parameters, changes: false, run: parameters => run( parameters as z.infer<S> ) };
}

function changeAction<S extends z.ZodObject>( name: string, description: string, parameters: S,
	run: ( parameters: z.infer<S> ) => Promise<ToolResult> ): Action {
	return { ...action( name, description, parameters, run ), changes: true };
}

export const listingActionName = "list_actions";

/**
 * [Claude] Is the text that `list_actions` returns before the actions themselves.
 * Unlike the name, description and schema of the tool `multitool`, this text and the actions can change at any time,
 * because the client never sees them as part of a tool definition.
 */
const listingPreamble = "Call the tool `multitool` with `action` set to one of the action names below and `parameters` " +
	"set to an object with the parameters of that action, as described by its JSON schema. " +
	"Every action that works on files takes the repository as owner/name, and works on its default branch. " +
	"Every change to files is a commit. " +
	`The actions that change something (write_files, move_file, move_files, start_workflow, create_repository) run only as calls of ` +
	`the action ${batchActionName}, which takes a list of calls, even a list of one, and runs them one after another; ` +
	"with wait false it answers at once, and runs them in the background. " +
	"Use wait false whenever the user does not need to hear the outcome; if a call that ran without waiting fails, the " +
	"answer to the next call of any action begins with a line \"NOTICE:\" that tells of the failure, which must be " +
	"passed on to the user. The other actions return results, and run on their own, never inside a batch. " +
	"write_files makes every change to files, to one file or many, in one commit; prefer its " +
	"operations replace and insert for small edits, and use write only to rewrite a whole file, passing the version " +
	"that a read returned. Whenever more than one file is involved, use one write_files call for all the changes and one " +
	"read_files (or read_folder) call for all the reads, instead of one call per file. " +
	"search returns every line that contains all of the given phrases and none of the excluded ones, always up to " +
	"date, and says when it cuts the result short; count counts the matching lines and files. " +
	"find_files returns the paths of the files whose \"field: value\" lines meet conditions (e.g. the open tasks whose " +
	"assignee is John Smith, without the tag errands, that are due by today), optionally sorted by such values; " +
	"count_files counts them. Prefer them to searching an index for such questions, and put all the filtering in the " +
	"conditions. " +
	"find_by_name finds files by their paths with a glob pattern, binary files such as images and icons included, in " +
	"one repository or in many at once; count_by_name counts them. " +
	"move_file and move_files move files or folders in one commit, without changing any link, except in a repository " +
	`with the workflow .github/workflows/${moveWorkflowFile}, which makes the moves itself, e.g. to fix the links too; ` +
	"there they only start the workflow and never wait for it, so the files reach their new paths only once it has " +
	"run, and a failure of the workflow is told with a line \"NOTICE:\" too. To reorganize, prefer one move_files " +
	"call over many move_file calls. " +
	"list_commits lists the commits, with when and by whom, optionally only those that touched a file or folder, " +
	"without their files; show_commit_files gives the files that the commits of interest touched, without the diffs; " +
	"show_commit shows the whole message and the diffs of one commit. list_repositories lists the repositories. " +
	"list_workflow_runs lists the GitHub Actions runs of a repository; show_workflow_run shows one run and its jobs, " +
	"with their outcomes and failed steps, without logs; show_job_logs shows the end of the log of the failed step of " +
	"the jobs of interest; start_workflow starts a workflow without waiting for its outcome, which is to be checked " +
	"later with show_workflow_run. " +
	"Wherever GitHub pages a list (commits, the files of a commit, repositories, runs, the jobs of a run), the action " +
	"returns one page of it per call; when there is a next page, the result starts with a line \"MORE:\" that gives " +
	"its number, which the next call passes as page.";

/**
 * [Claude] Is the watchers of an installation that cannot watch runs of the move workflow, which fail every move in a
 * repository that has the workflow.
 */
const noMoveRunWaiters: MoveRunWaiters = {
	watch: async () => { throw new ToolFailure( "This server cannot watch workflow runs." ); },
	nudgeUrlTemplate: () => { throw new ToolFailure( "This server cannot watch workflow runs." ); }
};

export function createActions( token: string, fetcher: Fetcher, clientName: string | undefined, settings: Settings,
	queries: QueryService = localQueryService( token, fetcher ), waiters: MoveRunWaiters = noMoveRunWaiters,
	background: BackgroundBatches = noBackgroundBatches ): Action[] {
	// [Claude] Keep each opened repository for as long as the actions live, so that its default branch is looked up
	// once per repository instead of once per call.
	const repositories = new Map<string, Promise<GitHubRepository>>();
	function open( fullName: string ): Promise<GitHubRepository> {
		const key = fullName.trim().toLowerCase();
		let repository = repositories.get( key );
		if( repository === undefined ) {
			repository = GitHubRepository.open( token, fullName, fetcher );
			repositories.set( key, repository );
			repository.catch( () => repositories.delete( key ) );
		}
		return repository;
	}

	const moveRules = "Links to and from the moved files are not changed, except in a repository with the workflow " +
		`.github/workflows/${moveWorkflowFile}: there the action only starts the workflow, which then makes the moves and ` +
		"the commit, e.g. fixing the links too. The action never waits for the workflow, so the files reach their new " +
		"paths only once the workflow has run, and a failure of the workflow is told by a line \"NOTICE:\" at the start " +
		"of the answer to a later call of any action. It fails if a destination already exists.";
	/**
	 * [Claude] Makes the moves through the move workflow of the repository when it has one, else as a plain move.
	 * [Claude] The moves are checked against the files first, so that a mistake fails at once instead of in a run.
	 */
	async function move( repository: string, moves: Move[], message: string ): Promise<ToolResult> {
		const opened = await open( repository );
		const commit = commitFromMessage( message, clientName, settings.domain );
		if( !await opened.hasWorkflow( moveWorkflowFile ) )
			return await moveAndCommit( opened, moves, commit );
		plannedRelocations( ( await opened.snapshot() ).files.map( file => file.path ), moves );
		return success( await moveThroughWorkflow( opened, repository, moves, commit, clientName, waiters ) );
	}
	/**
	 * [Claude] Starts the workflow and returns the answer of `start_workflow`, which is an error result with the cause
	 * whenever the workflow could not be started, whatever went wrong.
	 */
	async function startWorkflow( repository: string, workflow: string,
		inputs: Record<string, string | number | boolean> | undefined ): Promise<ToolResult> {
		// [Claude] Accept the path of the workflow too, because GitHub names a workflow by its file name alone.
		const fileName = workflow.trim().replace( /^.*\//, "" );
		try {
			const opened = await open( repository );
			const run = await opened.dispatchWorkflow( fileName, Object.fromEntries( Object.entries( inputs ?? {} )
				.map( ( [ name, value ] ) => [ name, String( value ) ] ) ) );
			return success( startedRunText( fileName, opened.fullName, opened.branch, run ) );
		} catch( error ) {
			if( !( error instanceof ToolFailure ) )
				console.error( error );
			return failure( workflowStartFailureText( fileName, repository.trim(), error ) );
		}
	}
	const phrasesField = z.union( [ z.string().min( 1 ), z.array( z.string().min( 1 ) ).min( 1 ) ] );
	const folderField = z.string().optional().describe( "A folder, relative to the root of the repository, to search only " +
		"the files under it; omit to search the whole repository." );
	const searchParameters = z.object( {
		repository: repositoryField,
		phrase: phrasesField.describe( "The text to look for, as it appears in the files; or a list of such texts, " +
			"which a line must all contain, in any order." ),
		exclude: phrasesField.optional().describe( "A text, or a list of texts, that a line must not contain; e.g. " +
			"[\"#draft\", \"#archived\"]." ),
		folder: folderField
	} );
	function asList( value: string | string[] | undefined ): string[] {
		return value === undefined ? [] : typeof value === "string" ? [ value ] : value;
	}
	async function query( repository: string, request: QueryRequest ): Promise<ToolResult> {
		const result = await queries.run( repository, request );
		return result.isError ? { content: [ { type: "text", text: result.text } ], isError: true } : success( result.text );
	}
	function searchRequest( kind: "search" | "count", phrase: string | string[], exclude: string | string[] | undefined,
		folder: string | undefined ): QueryRequest {
		return { kind, folder, query: { phrases: asList( phrase ), excluded: asList( exclude ) } };
	}
	const fieldNameField = z.string().min( 1 ).describe( "The name of the field, e.g. \"assignee\", \"due\" or \"tags\"." );
	const dividerField = z.string().min( 1 ).optional().describe( "The text between the field and its value; \":\" if " +
		"omitted." );
	const numericField = z.boolean().optional().describe( "True to compare the values as numbers, so that 504 is less " +
		"than 3690; as strings, it is greater." );
	const fieldSearchParameters = z.object( {
		repository: repositoryField,
		conditions: z.array( z.object( {
			field: fieldNameField,
			divider: dividerField,
			test: z.enum( fieldTests ).describe( "equals, not_equals, less, greater, less_or_equal, greater_or_equal: " +
				"some value of the field compares so with the value. contains: some value contains the value. matches: " +
				"some value matches the value as a JavaScript regular expression, anywhere in the value unless anchored " +
				"with ^ and $. Caution: a wrong pattern gives a wrong answer that the caller cannot check, so use " +
				"matches only when the other tests cannot express the condition, and keep the pattern simple. missing: the " +
				"field has no value at all." ),
			value: z.string().optional().describe( "The value to compare with, or for matches the regular expression; " +
				"omit for missing." ),
			not: z.boolean().optional().describe( "True for the opposite of the condition: it holds when no value of " +
				"the field passes the test, or, with missing, when the field has a value." ),
			list: z.boolean().optional().describe( "True when the values of the field are the \"- \" lines under the " +
				"field line, as with tags." ),
			numeric: numericField,
			case_insensitive: z.boolean().optional().describe( "True to ignore case in the field and the values." )
		} ) ).describe( "The conditions, all of which a file must meet; an empty list finds every text file." ),
		folder: folderField,
		sort: z.array( z.object( {
			field: fieldNameField,
			divider: dividerField,
			numeric: numericField,
			descending: z.boolean().optional().describe( "True to put the greatest value first." )
		} ) ).optional().describe( "The sort keys, by the first value of each field: the first key decides, each next " +
			"one only breaks ties, and files without a value go at the end. Files that tie on every key are in order of " +
			"path; omit the sort for order of path." )
	} );
	type FieldSearchParameters = z.infer<typeof fieldSearchParameters>;
	async function fieldQuery( repository: string, kind: "find_files" | "count_files",
		conditions: FieldSearchParameters["conditions"], folder: string | undefined,
		sort: FieldSearchParameters["sort"] ): Promise<ToolResult> {
		const request: FieldQuery = {
			conditions: conditions.map( condition => ( {
				field: condition.field,
				divider: condition.divider ?? ":",
				list: condition.list ?? false,
				caseInsensitive: condition.case_insensitive ?? false,
				test: condition.test,
				value: condition.value,
				numeric: condition.numeric ?? false,
				not: condition.not ?? false
			} ) ),
			sort: ( sort ?? [] ).map( key => ( {
				field: key.field,
				divider: key.divider ?? ":",
				numeric: key.numeric ?? false,
				descending: key.descending ?? false
			} ) )
		};
		const problem = fieldQueryProblem( request );
		if( problem !== undefined )
			throw new ToolFailure( problem );
		return await query( repository, { kind, folder, query: request } );
	}
	// [Claude] Hand the blobs of each commit to the cache, so that the next query need not fetch them; a failure there
	// only costs that fetch, so it is logged instead of failing the change, which is already committed.
	async function remember( repository: string, blobs: NewBlob[] ): Promise<void> {
		try {
			if( blobs.length > 0 )
				await queries.remember( repository, blobs );
		} catch( error ) {
			console.error( error );
		}
	}

	const nameSearchParameters = z.object( {
		pattern: z.string().min( 1 ).describe( "The glob pattern that the whole path of a file must match. * matches any " +
			"characters but /, ? one character but /, ** as a whole segment any number of folders, none included, " +
			"[abc] or [a-z] one character of a class ([!abc] one that is not), {a,b} either alternative; e.g. " +
			"\"**/*.ico\" for every .ico file at any depth, root included, \"src/*.{ts,js}\" for the TypeScript and " +
			"JavaScript files directly under src." ),
		repository: z.string().optional().describe( "The repository as owner/name; or a glob pattern over the names of " +
			"the repositories that the token of the server reaches, matched against owner/name if it contains a /, else " +
			"against the name alone (e.g. \"*mcp*\" or \"Acme.*\"); omit to search every one of them." )
	} );
	async function nameSearch( kind: "find" | "count", pattern: string, repository: string | undefined ): Promise<ToolResult> {
		// [Claude] Refuse a malformed pattern before asking GitHub anything.
		globRegex( pattern );
		const named = repository?.trim() ?? "";
		const grouped = named === "" || isGlob( named );
		let targets = [ named ];
		if( grouped ) {
			const repositoryPattern = globRegex( named === "" ? "*/*" : named.includes( "/" ) ? named : `*/${named}` );
			targets = ( await listRepositories( token, fetcher ) ).map( summary => summary.fullName )
				.filter( fullName => repositoryPattern.test( fullName ) )
				.sort( ( a, b ) => a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0 );
			if( targets.length === 0 )
				throw new ToolFailure( `No repository that the token of the server reaches matches "${named}".` );
		}
		const results = await Promise.all( targets.map( async target =>
			( { repository: target, matches: await queries.matchPaths( target, pattern ) } ) ) );
		return success( kind === "find" ? findByNameResult( results, grouped ) : countByNameResult( results, grouped ) );
	}

	const fromField = z.string().describe( "The file or folder to move, relative to the root of the repository." );
	const toField = z.string().describe( "Its new path, relative to the root of the repository; for a folder, the new path " +
		"of the folder itself." );

	const actions = [
		action( "list_files","Lists the files and folders directly under a folder of the repository, one per line, each " +
			"folder with a trailing \"/\"; with recurse, every file and folder under it at any depth, binary files included " +
			"(with an empty path, the whole repository in one call). Use recurse to find files that search cannot, such as " +
			`images and icons. A listing longer than ${maximumListingBytes} bytes shows only its first entries, after a line ` +
			"starting with \"TRUNCATED:\" that gives the totals.",
			z.object( {
				repository: repositoryField,
				path: z.string().describe( "Folder path relative to the root of the repository; empty for the root." ),
				recurse: z.boolean().optional().describe( "True to list everything under the folder at any depth, instead " +
					"of only what is directly under it." )
			} ),
			async ( { repository, path, recurse } ) => {
				const folder = path.trim() === "" ? "" : repositoryPathFromUserPath( path );
				const opened = await open( repository );
				return success( listing( recurse === true ? await opened.listTree( folder ) : await opened.listDirectory( folder ) ) );
			} ),

		action( "read_file", "Returns the text of a file, preceded by a line with its version; the operation write of " +
			"write_files needs that version.",
			z.object( { repository: repositoryField, path: pathField } ),
			async ( { repository, path } ) => {
				const file = await ( await open( repository ) ).readFile( repositoryPathFromUserPath( path ) );
				return success( `version: ${file.version}\n\n${file.text}` );
			} ),

		action( "read_files", "Returns the text and version of each file of a list, in one call, each after a line " +
			"\"=== file: <path>\". Use it instead of several read_file calls. If a path is not a file, nothing is read. " +
			`The files may add up to at most ${maximumReadBytes} bytes; for more, the error gives the size of each file, ` +
			"so that they can be read in several calls.",
			z.object( {
				repository: repositoryField,
				paths: z.array( pathField ).min( 1 ).max( maximumOperationCount ).describe( "The paths of the files, relative " +
					`to the root of the repository; at most ${maximumOperationCount}.` )
			} ),
			async ( { repository, paths } ) =>
				success( await readFiles( await open( repository ), paths.map( repositoryPathFromUserPath ) ) ) ),

		action( "read_folder", "Returns the text and version of every text file under a folder, at any depth, in one call, " +
			"in order of path, each after a line \"=== file: <path>\"; files that are not text by their extension are only " +
			`named at the end. The files may add up to at most ${maximumReadBytes} bytes; for more, the error gives the ` +
			"size of each file, so that they can be read with read_files in several calls.",
			z.object( {
				repository: repositoryField,
				path: z.string().describe( "Folder path relative to the root of the repository." )
			} ),
			async ( { repository, path } ) => {
				const folder = path.trim() === "" ? "" : repositoryPathFromUserPath( path );
				return success( await readFolder( await open( repository ), folder ) );
			} ),

		action( "search", "Finds every line of the text files of the repository that contains the phrase (or every one of " +
			"a list of phrases) and none of the excluded phrases, ignoring case, and returns the lines grouped by file, with " +
			"line numbers. The phrases are plain text, not patterns. A space in a phrase also matches \"%20\", so a file " +
			"name such as \"Meeting notes.md\" also finds the Markdown links to that file. It reads the current files, " +
			`so it sees changes at once. It shows at most ${maximumLineMatchCount} lines; when there are more, the result ` +
			"starts with \"TRUNCATED:\" and the total number of matching lines and files. A line longer than " +
			`${maximumLineLength} characters is cut down to the ${maximumLineLength} characters around the match.`,
			searchParameters,
			( { repository, phrase, exclude, folder } ) => query( repository, searchRequest( "search", phrase, exclude, folder ) ) ),

		action( "count", "Counts the lines of the text files of the repository that search would find, and the files they " +
			"are in, with the same matching rules, however many there are.",
			searchParameters,
			( { repository, phrase, exclude, folder } ) => query( repository, searchRequest( "count", phrase, exclude, folder ) ) ),

		action( "find_files", "Finds the text files of the repository that meet every condition, and returns how many " +
			"there are and their paths, not their contents. It reads the current files. A condition looks at the lines of " +
			"a file that start, after any indentation, with the field and then the divider (\":\" if omitted), such as " +
			"\"due: 2027-01-02\", and compares the text after the divider, trimmed, with the value; a blank value counts as " +
			"no value. These lines may be anywhere in the file: front matter gets no special treatment, and values are " +
			"compared as written, quotes included. The condition holds when some value of the field passes the test; with " +
			"not, when none does, so \"not due greater than 2026-12-03\" also keeps the files without a due. Values are " +
			"compared as plain strings, by character code, so dates written year-month-day compare in time order; numeric " +
			"compares them as numbers instead, and a value that is not a number then fails every test. With list, the " +
			"values are the items of the lines that start with \"- \" right under the field line, as in a list of tags. " +
			`It lists at most ${maximumPathMatchCount} paths; when there are more, the result starts with "TRUNCATED:". ` +
			"Example, the open tasks of John Smith without the tag errands that are due by 2026-12-03, soonest first: " +
			"folder \"docs\", conditions [{field: \"assignee\", test: \"equals\", value: \"John Smith\"}, " +
			"{field: \"tags\", list: true, test: \"matches\", value: \"^errands(/|$)\", not: true}, {field: \"completed\", " +
			"test: \"missing\"}, {field: \"due\", test: \"greater\", value: \"2026-12-03\", not: true}], sort [{field: " +
			"\"due\"}]; the expression catches the tag errands and the tags nested under it, such as " +
			"\"errands/kind/bank\", which equals would miss, but not a tag such as \"no-errands\".",
			fieldSearchParameters,
			( { repository, conditions, folder, sort } ) => fieldQuery( repository, "find_files", conditions, folder, sort ) ),

		action( "count_files", "Counts the files that find_files would find, with the same parameters and matching rules, " +
			"however many there are; the sort, if given, is ignored.",
			fieldSearchParameters,
			( { repository, conditions, folder, sort } ) => fieldQuery( repository, "count_files", conditions, folder, sort ) ),

		action( "find_by_name", "Finds the files whose paths match a glob pattern (not a regular expression), binary " +
			"files included, in one repository or in many at once, and returns their paths in order of path; with more " +
			"than one repository, the paths of each come after a line \"=== repository: <owner/name>\". The pattern must " +
			"match the whole path from the root of the repository, ignoring case. It reads the current files, so it sees " +
			`changes at once. It shows at most ${maximumPathMatchCount} paths; when there are more, the result starts with ` +
			"\"TRUNCATED:\" and the total number of matching files and repositories. Repositories that could not be " +
			"searched are named at the end, with the reason.",
			nameSearchParameters,
			( { pattern, repository } ) => nameSearch( "find", pattern, repository ) ),

		action( "count_by_name", "Counts the files that find_by_name would find, with the same matching rules, however " +
			"many there are; with more than one repository, also how many in each repository that has any.",
			nameSearchParameters,
			( { pattern, repository } ) => nameSearch( "count", pattern, repository ) ),

		action( "list_commits", "Lists one page of the commits, newest first, each with its id, date, who made it and its " +
			"summary line, without the files it touched; show_commit_files gives those, for the commits of interest. Use " +
			"it to find what changed recently, or the history of a file or folder; the history of a file stops where the " +
			"file was moved. When there are more commits, the result starts with \"MORE:\" and the number of the next page.",
			z.object( {
				repository: repositoryField,
				path: z.string().optional().describe( "A file or folder, relative to the root of the repository, to list only " +
					"the commits that touched it; omit for all commits." ),
				count: z.number().int().min( 1 ).max( maximumCommitCount ).optional().describe( "How many commits a page " +
					`holds; ${maximumCommitCount} if omitted, which is also the most.` ),
				page: z.number().int().min( 1 ).optional().describe( "1, or omitted, for the latest commits; 2 for the ones " +
					"before those, and so on." )
			} ),
			async ( { repository, path, count, page } ) => {
				const repositoryPath = optionalRepositoryPath( path );
				const listed = await ( await open( repository ) ).listCommits( repositoryPath ?? "", count ?? maximumCommitCount, page ?? 1 );
				if( listed.items.length === 0 )
					return success( repositoryPath === undefined ? "No commits found." : `No commits found for "${repositoryPath}".` );
				return success( withNextPage( commitListing( listed.items, settings.timeZone ), listed.hasNextPage, page ?? 1, "commits" ) );
			} ),

		action( "show_commit_files", "Shows, for each of the given commits, its id, date, who made it and its summary line, " +
			"and the files it added, changed, moved or deleted, without the diffs; the first 300 files of each commit, with " +
			"a line saying so when it has more, which show_commit pages through. Use it after list_commits, which lists the " +
			"commits without their files.",
			z.object( {
				repository: repositoryField,
				ids: z.array( z.string().min( 1 ) ).min( 1 ).max( maximumFilesCommitCount ).describe( "The ids of the " +
					`commits, as list_commits returned them, e.g. "a1b2c3d"; at most ${maximumFilesCommitCount}.` )
			} ),
			async ( { repository, ids } ) => {
				const opened = await open( repository );
				const commits = await Promise.all( ids.map( id => opened.readCommit( id.trim(), 1 ) ) );
				return success( commitListing( commits, settings.timeZone ) );
			} ),

		action( "show_commit", "Shows what exactly changed in one commit: its whole message and the diff of each file it " +
			"touched, however long, 300 files per page. When the commit has more files, the result starts with \"MORE:\" " +
			"and the number of the next page.",
			z.object( {
				repository: repositoryField,
				id: z.string().min( 1 ).describe( "The commit id that list_commits returned, e.g. \"a1b2c3d\"." ),
				page: z.number().int().min( 1 ).optional().describe( "1, or omitted, for the first 300 files; 2 for the ones " +
					"after those, and so on." )
			} ),
			async ( { repository, id, page } ) => {
				const commit = await ( await open( repository ) ).readCommit( id.trim(), page ?? 1 );
				return success( commitDetail( commit, page ?? 1, settings.timeZone ) );
			} ),

		changeAction( "write_files", "Applies a list of operations to files in one commit, all or nothing, in order: create a " +
			"file, replace the whole text of a file, replace a passage, insert text, delete a file. Use it for every change " +
			"to files, with a list of one for a single change; prefer replace and insert for small edits, and write only " +
			"to rewrite a whole file. Several operations may work on the same file, each on the result of the ones before. " +
			"If any operation fails, or a file changed since the version given for it, or the branch changed while the " +
			"commit was being made, nothing is committed and the error names the files. " +
			`At most ${maximumOperationCount} operations, whose texts add up to at most ${maximumWriteBytes} bytes; a ` +
			"bigger call is refused with the number of bytes it is over, and must be split into several calls.",
			z.object( {
				repository: repositoryField,
				operations: z.array( z.discriminatedUnion( "operation", [
					z.object( {
						operation: z.literal( "create" ),
						path: pathField,
						text: z.string().describe( "The whole text of the new file." )
					} ).describe( "Creates a new file; fails if the file already exists." ),
					z.object( {
						operation: z.literal( "write" ),
						path: pathField,
						text: z.string().describe( "The whole new text of the file." ),
						version: versionField.describe( "The version that read_file, read_files or read_folder returned." )
					} ).describe( "Replaces the whole text of an existing file." ),
					z.object( {
						operation: z.literal( "replace" ),
						path: pathField,
						old_text: z.string().min( 1 ).describe( "The passage to replace, quoted exactly as it is in the file; " +
							"it must occur exactly once." ),
						new_text: z.string().describe( "The text that takes its place; empty to delete the passage." ),
						version: optionalVersionField
					} ).describe( "Replaces a passage of a file with new text." ),
					z.object( {
						operation: z.literal( "insert" ),
						path: pathField,
						after_text: z.string().min( 1 ).optional().describe( "The passage after which to insert, quoted exactly; " +
							"it must occur exactly once. Omit to append at the end of the file." ),
						text: z.string().min( 1 ).describe( "The text to insert, including any line breaks it needs." ),
						version: optionalVersionField
					} ).describe( "Inserts text into a file." ),
					z.object( {
						operation: z.literal( "delete" ),
						path: pathField,
						version: optionalVersionField
					} ).describe( "Deletes a file. The deletion is a commit, so it can be undone from the git history." )
				] ) ).min( 1 ).max( maximumOperationCount ).describe( `The operations, at most ${maximumOperationCount}.` ),
				message: messageField
			} ),
			async ( { repository, operations, message } ) => {
				const checked: FileOperation[] = operations.map( operation => {
					const path = repositoryPathFromUserPath( operation.path );
					switch( operation.operation ) {
						case "create": return { operation: "create", path, text: operation.text };
						case "write": return { operation: "write", path, text: operation.text, version: operation.version };
						case "replace": return { operation: "replace", path, oldText: operation.old_text, newText: operation.new_text, version: operation.version };
						case "insert": return { operation: "insert", path, afterText: operation.after_text, text: operation.text, version: operation.version };
						case "delete": return { operation: "delete", path, version: operation.version };
					}
				} );
				return success( await writeFiles( await open( repository ), checked, commitFromMessage( message, clientName, settings.domain ),
					blobs => remember( repository, blobs ) ) );
			} ),

		changeAction( "move_file", `Renames or moves one file or folder. ${moveRules}`,
			z.object( { repository: repositoryField, from_path: fromField, to_path: toField, message: messageField } ),
			async ( { repository, from_path, to_path, message } ) => {
				const moves = [ { from: repositoryPathFromUserPath( from_path ), to: repositoryPathFromUserPath( to_path ) } ];
				return await move( repository, moves, message );
			} ),

		changeAction( "move_files", "Renames or moves several files or folders in one commit, as if all moved at the same moment, so " +
			`two files can even swap places. ${moveRules} Use it instead of many move_file calls.`,
			z.object( {
				repository: repositoryField,
				moves: z.array( z.object( { from_path: fromField, to_path: toField } ) ).min( 1 ).max( maximumMoveCount )
					.describe( `The moves, at most ${maximumMoveCount}; no file or folder may be moved twice.` ),
				message: messageField
			} ),
			async ( { repository, moves, message } ) => {
				const checked = moves.map( move => ( { from: repositoryPathFromUserPath( move.from_path ), to: repositoryPathFromUserPath( move.to_path ) } ) );
				return await move( repository, checked, message );
			} ),

		action( "list_repositories", "Lists the repositories that the token of the server reaches, each with its name as " +
			"owner/name, whether it is public or private, its description, its default branch, the date of its last push, " +
			`and whether it is archived or a fork; ${maximumRepositoryCount} per page. When there are more, the result ` +
			"starts with \"MORE:\" and the number of the next page.",
			z.object( {
				visibility: z.enum( [ "all", "public", "private" ] ).optional().describe( "Which repositories to list; all " +
					"if omitted." ),
				sort: z.enum( [ "name", "pushed" ] ).optional().describe( "\"name\" for alphabetical order, \"pushed\" for " +
					"the latest push first; \"pushed\" if omitted." ),
				page: z.number().int().min( 1 ).optional().describe( "1, or omitted, for the first page; 2 for the next, and " +
					"so on." )
			} ),
			async ( { visibility, sort, page } ) => {
				const listed = await listRepositoryPage( token, visibility ?? "all", sort ?? "pushed", page ?? 1, fetcher );
				return success( withNextPage( repositoryListing( listed.items, settings.timeZone ), listed.hasNextPage,
					page ?? 1, "repositories" ) );
			} ),

		action( "list_workflow_runs", "Lists one page of the GitHub Actions runs of the repository, newest first, each with " +
			"its id, workflow, title, branch, outcome (passed, failed, in progress and so on) and date. When there are more " +
			"runs, the result starts with \"MORE:\" and the number of the next page.",
			z.object( {
				repository: repositoryField,
				count: z.number().int().min( 1 ).max( maximumRunCount ).optional().describe( "How many runs a page holds; " +
					`${maximumRunCount} if omitted, which is also the most.` ),
				page: z.number().int().min( 1 ).optional().describe( "1, or omitted, for the latest runs; 2 for the ones " +
					"before those, and so on." )
			} ),
			async ( { repository, count, page } ) => {
				const listed = await ( await open( repository ) ).listWorkflowRuns( count ?? maximumRunCount, page ?? 1 );
				return success( listed.items.length === 0 ? "No workflow runs found."
					: withNextPage( runListing( listed.items, settings.timeZone ), listed.hasNextPage, page ?? 1, "runs" ) );
			} ),

		action( "show_workflow_run", "Shows one GitHub Actions run: its outcome, and for each job its id, its outcome and " +
			"its failed steps, 100 jobs per page, without logs; show_job_logs shows the logs of the jobs of interest. When " +
			"there are more jobs, the result starts with \"MORE:\" and the number of the next page.",
			z.object( {
				repository: repositoryField,
				id: z.number().int().min( 1 ).describe( "The id of the run, as list_workflow_runs returned it." ),
				page: z.number().int().min( 1 ).optional().describe( "1, or omitted, for the first 100 jobs; 2 for the next " +
					"100, and so on." )
			} ),
			async ( { repository, id, page } ) => {
				const opened = await open( repository );
				const [ run, jobs ] = await Promise.all( [ opened.readWorkflowRun( id ), opened.listRunJobPage( id, page ?? 1 ) ] );
				return success( withNextPage( runDetail( run, jobs.items, settings.timeZone ), jobs.hasNextPage, page ?? 1, "jobs" ) );
			} ),

		changeAction( "start_workflow", "Starts a GitHub Actions workflow of the repository on its default branch, as " +
			"\"Run workflow\" on GitHub does; the workflow must have a workflow_dispatch trigger. The answer gives the id " +
			"and the address of the run, but not its outcome: check that later with show_workflow_run. Call it in a batch " +
			"with wait true, so that the answer gives the id of the run. When the workflow cannot be started, the answer " +
			"gives the cause in a plain sentence, then details for working out the cause, which are not to be read out to " +
			"the user.",
			z.object( {
				repository: repositoryField,
				workflow: z.string().min( 1 ).describe( "The file name of the workflow in .github/workflows, e.g. " +
					"\"build.yml\"." ),
				inputs: z.record( z.string(), z.union( [ z.string(), z.number(), z.boolean() ] ) ).optional().describe(
					"The inputs that the workflow declares under workflow_dispatch, by name, e.g. {\"environment\": " +
					"\"staging\"}; omit for none, or to let the inputs take their defaults." )
			} ),
			( { repository, workflow, inputs } ) => startWorkflow( repository, workflow, inputs ) ),

		action( "show_job_logs", "Shows, for each of the given GitHub Actions jobs, its outcome and the last " +
			`${logLineCount} lines of the log of the step that failed, or of the whole job when no step failed. Use it ` +
			"after show_workflow_run, which gives the ids of the jobs of a run and their failed steps.",
			z.object( {
				repository: repositoryField,
				ids: z.array( z.number().int().min( 1 ) ).min( 1 ).max( maximumLoggedJobCount ).describe( "The ids of the jobs, " +
					`as show_workflow_run returned them; at most ${maximumLoggedJobCount}.` )
			} ),
			async ( { repository, ids } ) => {
				const opened = await open( repository );
				const jobs = await Promise.all( ids.map( async id => {
					const [ job, log ] = await Promise.all( [ opened.readWorkflowJob( id ), opened.readJobLog( id ) ] );
					return { job, log };
				} ) );
				return success( jobLogs( jobs, logLineCount ) );
			} ),

		// [Claude] Offer no action that deletes a repository, because the git history cannot undo that.
		changeAction( "create_repository", "Creates a new, empty repository in the GitHub account of the token of the server, " +
			"with no commits; the first write_files call makes its first commit. Fails if a repository with that name " +
			"already exists.",
			z.object( {
				name: z.string().min( 1 ).describe( "The name of the new repository, without the owner, e.g. \"my-project\"; " +
					"letters, digits, \".\", \"-\" and \"_\" only." ),
				description: z.string().optional().describe( "A short description of the repository, shown on GitHub." ),
				private: z.boolean().optional().describe( "Whether the repository is private; true if omitted. " +
					"Pass false only when the user asked for a public repository." )
			} ),
			async ( { name, description, private: isPrivate } ) => {
				const created = await createRepository( token, name, description, isPrivate ?? true, fetcher );
				return success( `Created the ${created.isPrivate ? "private" : "public"} repository "${created.fullName}", ` +
					`default branch "${created.defaultBranch}".` );
			} )
	];

	const changeActionNames = actions.filter( found => found.changes ).map( found => found.name ).join( ", " );
	actions.push( action( batchActionName, "Runs a list of calls of the actions that change something " +
		`(${changeActionNames}), which run only this way, even a single one. The calls run one after another, in order, ` +
		"each as it would on its own, so each that changes files makes its own commit; the first that fails stops the batch, and the ones " +
		"after it are not run. Every call is checked against the parameters of its action before any runs. With wait " +
		"true (the default), the answer gives the result of each call. With wait false, the answer comes at once, and the " +
		"calls run in the background; a failure is told in a line " +
		"\"NOTICE:\" at the start of the answer to the next call of any action. Prefer wait false whenever the user does " +
		"not need to hear the outcome.",
		z.object( {
			calls: z.array( z.object( {
				action: z.string().min( 1 ).describe( `The name of an action that changes something: ${changeActionNames}.` ),
				parameters: z.union( [ z.record( z.string(), z.unknown() ), z.string() ] ).describe( "The parameters of " +
					"that action, as an object." )
			} ) ).min( 1 ).max( maximumBatchCallCount ).describe( `The calls, in the order in which they run; at most ` +
				`${maximumBatchCallCount}.` ),
			wait: z.boolean().optional().describe( "False to answer at once and run the calls in the background; true if " +
				"omitted." )
		} ),
		async ( { calls, wait } ) => {
			const checked = checkedCalls( actions, calls );
			if( wait !== false ) {
				const outcome = await runCalls( checked );
				return outcome.isError ? failure( outcome.text ) : success( outcome.text );
			}
			await background.start( { clientName, calls: checked.map( call => ( { action: call.name, parameters: call.parameters } ) ),
				acceptedAt: new Date().toISOString() } );
			return success( `Accepted ${checked.length === 1 ? "the call" : `all ${checked.length} calls`}; ` +
				`${checked.length === 1 ? "it runs" : "they run one after another"} in the background. If one fails, the ` +
				"answer to the next call of any action begins with a line \"NOTICE:\" that tells of the failure." );
		} ) );
	return actions;
}

/**
 * [Claude] Returns the parameters checked against the schema of the action.
 * Parameters given as a JSON string are accepted too, because models sometimes encode a nested object that way.
 */
function checkedParameters( found: Action, parameters: unknown ): unknown {
	let given = parameters ?? {};
	if( typeof given === "string" ) {
		try {
			given = JSON.parse( given );
		} catch {
			throw new ToolFailure( `The parameters of "${found.name}" must be an object, not a string that is not JSON.` );
		}
	}
	const parsed = found.parameters.strict().safeParse( given );
	if( !parsed.success )
		throw new ToolFailure( `Wrong parameters for "${found.name}":\n${z.prettifyError( parsed.error )}\n\n` +
			`Its parameters: ${parametersSchemaText( found.parameters )}` );
	return parsed.data;
}

/**
 * [Claude] Returns the calls of a batch, each checked against the parameters of its action, which must be one that
 * changes something; if any call is wrong, none runs, and the failure names every wrong call.
 */
export function checkedCalls( actions: readonly Action[], calls: readonly { action: string; parameters: unknown }[] ): CheckedCall[] {
	const problems: string[] = [];
	const checked: CheckedCall[] = [];
	calls.forEach( ( call, index ) => {
		const name = call.action.trim();
		const found = actions.find( candidate => candidate.name === name );
		const label = `Call ${index + 1} (${name})`;
		if( found === undefined || !found.changes ) {
			problems.push( `${label}: ${found === undefined ? "there is no such action" : "this action changes nothing, so it " +
				"runs on its own, not inside a batch"}. The actions that a batch runs are: ` +
				`${actions.filter( candidate => candidate.changes ).map( candidate => candidate.name ).join( ", " )}.` );
			return;
		}
		try {
			const parameters = checkedParameters( found, call.parameters );
			checked.push( { name, parameters, run: () => found.run( parameters ) } );
		} catch( error ) {
			if( !( error instanceof ToolFailure ) )
				throw error;
			problems.push( `${label}: ${error.message}` );
		}
	} );
	if( problems.length > 0 )
		throw new ToolFailure( `Nothing was run:\n${problems.map( problem => `- ${problem}` ).join( "\n" )}` );
	return checked;
}

function parametersSchemaText( parameters: z.ZodObject ): string {
	const { properties, required } = z.toJSONSchema( parameters ) as { properties?: unknown; required?: unknown };
	return JSON.stringify( required === undefined ? { properties } : { properties, required } );
}

export function actionListing( actions: Action[] ): string {
	const sections = actions.map( action => `## ${action.name}${action.changes ? ` (only as a call of ${batchActionName})` : ""}` +
		`\n\n${action.description}\n\nParameters: ${parametersSchemaText( action.parameters )}` );
	return [ listingPreamble, ...sections ].join( "\n\n" );
}

/**
 * [Claude] Runs the action that a call of the tool `multitool` names, after checking its parameters against the schema
 * of the action, and puts before its result the failures of the batches that ran without waiting.
 */
export async function dispatch( actions: Action[], name: string, parameters: unknown,
	background: BackgroundBatches = noBackgroundBatches ): Promise<ToolResult> {
	const result = await guarded( async () => {
		const trimmedName = name.trim();
		if( trimmedName === listingActionName )
			return success( actionListing( actions ) );
		const found = actions.find( action => action.name === trimmedName );
		if( found === undefined )
			throw new ToolFailure( `There is no action "${trimmedName}". The actions are: ${listingActionName}, ` +
				`${actions.map( action => action.name ).join( ", " )}. Call "${listingActionName}" to see their parameters.` );
		if( found.changes )
			throw new ToolFailure( `"${found.name}" changes something, so it runs only as a call of the action ` +
				`"${batchActionName}": call "${batchActionName}" with calls [{"action": "${found.name}", "parameters": ` +
				"{...}}], and wait false unless the outcome is needed. Nothing was run." );
		return await found.run( checkedParameters( found, parameters ) );
	} );
	// [Claude] Report the failures after the call instead of before it, so that a batch that fails while this call runs
	// is reported now instead of with the next call.
	let failures: string[] = [];
	try {
		failures = await background.takeFailures();
	} catch( error ) {
		console.error( error );
	}
	return withNotices( result, failures );
}

/**
 * [Claude] Is the name of the only tool that the server offers.
 * The Claude app resets the "always allow" permission of a tool whenever its definition changes, so the name,
 * description and schema of the tool, and the instructions of the server, are fixed text that must never change;
 * actions are added and changed behind the tool, in `createActions`.
 */
export const toolName = "multitool";

const serverInstructions = "Gives access to GitHub repositories through one tool, `multitool`. " +
	`Before the first other use of the tool in a conversation, call it with action "${listingActionName}", which ` +
	"describes every action and its parameters; then call it with the name of an action and the parameters of that action.";

const toolDescription = "Works with GitHub repositories: reads, searches and edits their files, moves and " +
	"deletes files, shows their history, and more. " +
	`Call it with action "${listingActionName}" first in every conversation, to learn the actions and their parameters; ` +
	"then call it with action set to the name of an action and parameters set to the parameters of that action.";

export function createServer( token: string, fetcher: Fetcher, clientName: string | undefined, settings: Settings,
	queries: QueryService, waiters: MoveRunWaiters, background: BackgroundBatches ): McpServer {
	const server = new McpServer( { name: "github-mcp", version: "1.0.0", icons: serverIcons( `https://${settings.domain}` ) },
		{ instructions: serverInstructions } );
	const actions = createActions( token, fetcher, clientName, settings, queries, waiters, background );
	server.registerTool( toolName, {
		description: toolDescription,
		inputSchema: z.object( {
			action: z.string().min( 1 ).describe( `The name of the action, e.g. "${listingActionName}" or "read_file".` ),
			parameters: z.union( [ z.record( z.string(), z.unknown() ), z.string() ] ).optional().describe( "The parameters of " +
				`the action, as an object, as "${listingActionName}" describes them; omit for "${listingActionName}".` )
		} ),
		// [Claude] The tool is marked read-only, not destructive and not reaching the open world, although some actions
		// [Claude] write, because the voice mode of the Claude app asks for approval on every call of any other tool,
		// [Claude] despite "always allow".
		// [Claude] Every change is a commit, so git history can undo it.
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
	}, async ( { action, parameters } ) => dispatch( actions, action, parameters, background ) );
	return server;
}

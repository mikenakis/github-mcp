import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { ToolFailure } from "./failure.ts";
import { maximumCommitCount, type GitHubRepository } from "./github.ts";
import { commitDetail, commitListing } from "./history.ts";
import { commitMessageWithTrailer, repositoryPathFromUserPath, textWithInsertion, textWithReplacement } from "./text.ts";

interface ToolResult {
	[key: string]: unknown;
	content: { type: "text"; text: string }[];
	isError?: boolean;
}

function success( text: string ): ToolResult {
	return { content: [ { type: "text", text } ] };
}

/**
 * [Claude] Runs a tool body and turns any failure into an error result, so that the client sees what went wrong
 * instead of a protocol error.
 */
async function guarded( body: () => Promise<ToolResult> ): Promise<ToolResult> {
	try {
		return await body();
	} catch( error ) {
		if( !( error instanceof ToolFailure ) )
			console.error( error );
		const message = error instanceof Error ? error.message : String( error );
		return { content: [ { type: "text", text: message } ], isError: true };
	}
}

const pathField = z.string().describe( "Path of the file, relative to the root of the repository, e.g. \"notes.md\"." );
const messageField = z.string().describe( "A one-line commit message saying what changed." );
const defaultCommitCount = 10;

function optionalRepositoryPath( userPath: string | undefined ): string | undefined {
	return userPath === undefined || userPath.trim() === "" ? undefined : repositoryPathFromUserPath( userPath );
}

export function createServer( repository: GitHubRepository, clientName: string | undefined ): McpServer {
	const server = new McpServer( { name: "github-mcp", version: "1.0.0" }, {
		instructions: "Reads and edits the docs, which are Markdown files in a private GitHub repository. " +
			"Every change is a commit. Prefer replace_text and insert_text for small edits; " +
			"use write_file only to rewrite a whole file, passing the version that read_file returned. " +
			"list_commits and show_commit show what changed when, and by whom."
	} );

	server.registerTool( "list_files", {
		description: "Lists the files and folders directly under a folder of the repository.",
		inputSchema: z.object( { path: z.string().describe( "Folder path relative to the root of the repository; empty for the root." ) } ),
		annotations: { readOnlyHint: true }
	}, async ( { path } ) => guarded( async () => {
		const folder = path.trim() === "" ? "" : repositoryPathFromUserPath( path );
		const entries = await repository.listDirectory( folder );
		const lines = entries.map( entry => entry.kind === "directory" ? `${entry.path}/` : entry.path );
		return success( lines.length === 0 ? "(empty)" : lines.join( "\n" ) );
	} ) );

	server.registerTool( "read_file", {
		description: "Returns the text of a file, preceded by a line with its version; write_file needs that version.",
		inputSchema: z.object( { path: pathField } ),
		annotations: { readOnlyHint: true }
	}, async ( { path } ) => guarded( async () => {
		const file = await repository.readFile( repositoryPathFromUserPath( path ) );
		return success( `version: ${file.version}\n\n${file.text}` );
	} ) );

	server.registerTool( "search", {
		description: "Finds files that contain a phrase, with the matching passages. " +
			"Changes from the last few minutes may not be found yet.",
		inputSchema: z.object( { phrase: z.string().min( 1 ).describe( "The words to look for." ) } ),
		annotations: { readOnlyHint: true }
	}, async ( { phrase } ) => guarded( async () => {
		const hits = await repository.search( phrase );
		if( hits.length === 0 )
			return success( "Nothing found." );
		const blocks = hits.map( hit => [ hit.path, ...hit.fragments.map( fragment => `    ${fragment.replaceAll( "\n", "\n    " )}` ) ].join( "\n" ) );
		return success( blocks.join( "\n\n" ) );
	} ) );

	server.registerTool( "list_commits", {
		description: "Lists the latest commits, newest first, each with its id, date, who made it, its message and the files " +
			"it added, changed, moved or deleted. Use it to find what changed recently, which file changed last, " +
			"or the history of a file or folder; the history of a file stops where the file was moved.",
		inputSchema: z.object( {
			path: z.string().optional().describe( "A file or folder, relative to the root of the repository, to list only " +
				"the commits that touched it; omit for all commits." ),
			count: z.number().int().min( 1 ).max( maximumCommitCount ).optional().describe( "How many commits to list; " +
				`${defaultCommitCount} if omitted, at most ${maximumCommitCount}.` ),
			page: z.number().int().min( 1 ).optional().describe( "1, or omitted, for the latest commits; 2 for the ones " +
				"before those, and so on." )
		} ),
		annotations: { readOnlyHint: true }
	}, async ( { path, count, page } ) => guarded( async () => {
		const repositoryPath = optionalRepositoryPath( path );
		const commits = await repository.listCommits( repositoryPath ?? "", count ?? defaultCommitCount, page ?? 1 );
		if( commits.length === 0 )
			return success( repositoryPath === undefined ? "No commits found." : `No commits found for "${repositoryPath}".` );
		return success( commitListing( commits ) );
	} ) );

	server.registerTool( "show_commit", {
		description: "Shows what exactly changed in one commit: its whole message and the diff of each file it touched. " +
			"A long result is cut short; pass a path to see the changes of one file only.",
		inputSchema: z.object( {
			id: z.string().min( 1 ).describe( "The commit id that list_commits returned, e.g. \"a1b2c3d\"." ),
			path: z.string().optional().describe( "A file or folder, relative to the root of the repository, to show only " +
				"its changes; omit for all files." )
		} ),
		annotations: { readOnlyHint: true }
	}, async ( { id, path } ) => guarded( async () => {
		const commit = await repository.readCommit( id.trim() );
		return success( commitDetail( commit, optionalRepositoryPath( path ) ) );
	} ) );

	server.registerTool( "create_file", {
		description: "Creates a new file; fails if the file already exists.",
		inputSchema: z.object( { path: pathField, text: z.string().describe( "The whole text of the new file." ), message: messageField } )
	}, async ( { path, text, message } ) => guarded( async () => {
		const repositoryPath = repositoryPathFromUserPath( path );
		await repository.writeFile( repositoryPath, text, undefined, commitMessageWithTrailer( message, clientName ) );
		return success( `Created "${repositoryPath}".` );
	} ) );

	server.registerTool( "replace_text", {
		description: "Replaces a passage of a file with new text. The passage must occur exactly once in the file.",
		inputSchema: z.object( {
			path: pathField,
			old_text: z.string().min( 1 ).describe( "The passage to replace, quoted exactly as it is in the file." ),
			new_text: z.string().describe( "The text that takes its place; empty to delete the passage." ),
			message: messageField
		} )
	}, async ( { path, old_text, new_text, message } ) => guarded( async () => {
		const file = await repository.readFile( repositoryPathFromUserPath( path ) );
		const text = textWithReplacement( file.text, file.path, old_text, new_text );
		await repository.writeFile( file.path, text, file.version, commitMessageWithTrailer( message, clientName ) );
		return success( `Changed "${file.path}".` );
	} ) );

	server.registerTool( "insert_text", {
		description: "Inserts text right after a passage that occurs exactly once in the file, " +
			"or at the end of the file when no passage is given.",
		inputSchema: z.object( {
			path: pathField,
			after_text: z.string().min( 1 ).optional().describe( "The passage after which to insert, quoted exactly; omit to append." ),
			text: z.string().min( 1 ).describe( "The text to insert, including any line breaks it needs." ),
			message: messageField
		} )
	}, async ( { path, after_text, text, message } ) => guarded( async () => {
		const file = await repository.readFile( repositoryPathFromUserPath( path ) );
		const newText = textWithInsertion( file.text, file.path, after_text, text );
		await repository.writeFile( file.path, newText, file.version, commitMessageWithTrailer( message, clientName ) );
		return success( `Changed "${file.path}".` );
	} ) );

	server.registerTool( "write_file", {
		description: "Replaces the whole text of an existing file. " +
			"Pass the version that read_file returned; if the file changed since, the write fails.",
		inputSchema: z.object( {
			path: pathField,
			text: z.string().describe( "The whole new text of the file." ),
			version: z.string().min( 1 ).describe( "The version that read_file returned." ),
			message: messageField
		} )
	}, async ( { path, text, version, message } ) => guarded( async () => {
		const repositoryPath = repositoryPathFromUserPath( path );
		await repository.writeFile( repositoryPath, text, version, commitMessageWithTrailer( message, clientName ) );
		return success( `Rewrote "${repositoryPath}".` );
	} ) );

	server.registerTool( "move_file", {
		description: "Renames or moves a file; fails if the destination already exists.",
		inputSchema: z.object( {
			from_path: pathField,
			to_path: z.string().describe( "The new path, relative to the root of the repository." ),
			message: messageField
		} )
	}, async ( { from_path, to_path, message } ) => guarded( async () => {
		const fromPath = repositoryPathFromUserPath( from_path );
		const toPath = repositoryPathFromUserPath( to_path );
		if( fromPath === toPath )
			throw new ToolFailure( "The source and the destination are the same path." );
		const existing = await repository.tryReadFile( toPath );
		if( existing !== undefined )
			throw new ToolFailure( `"${toPath}" already exists.` );
		const file = await repository.readFile( fromPath );
		await repository.moveFile( fromPath, toPath, file.version, commitMessageWithTrailer( message, clientName ) );
		return success( `Moved "${fromPath}" to "${toPath}".` );
	} ) );

	server.registerTool( "delete_file", {
		description: "Deletes a file. The deletion is a commit, so it can be undone from the git history.",
		inputSchema: z.object( { path: pathField, message: messageField } ),
		annotations: { destructiveHint: true }
	}, async ( { path, message } ) => guarded( async () => {
		const file = await repository.readFile( repositoryPathFromUserPath( path ) );
		await repository.deleteFile( file.path, file.version, commitMessageWithTrailer( message, clientName ) );
		return success( `Deleted "${file.path}".` );
	} ) );

	return server;
}

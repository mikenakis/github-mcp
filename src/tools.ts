import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { ToolFailure } from "./failure.ts";
import type { GitHubRepository } from "./github.ts";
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

const pathField = z.string().describe( "Path of the file, relative to the root of the vault, e.g. \"docs/notes.md\"." );
const messageField = z.string().describe( "A one-line commit message saying what changed." );

export function createServer( repository: GitHubRepository, clientName: string | undefined ): McpServer {
	const server = new McpServer( { name: "github-mcp", version: "1.0.0" }, {
		instructions: "Reads and edits the Markdown notes in an Obsidian vault, which is a GitHub repository. " +
			"His docs are under the folder \"Claude\"; the rest of the vault holds his blog and other notes. " +
			"Every change is a commit. Prefer replace_text and insert_text for small edits; " +
			"use write_file only to rewrite a whole file, passing the version that read_file returned."
	} );

	server.registerTool( "list_files", {
		description: "Lists the files and folders directly under a folder of the vault.",
		inputSchema: z.object( { path: z.string().describe( "Folder path relative to the root of the vault; empty for the root." ) } ),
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
			to_path: z.string().describe( "The new path, relative to the root of the vault." ),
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

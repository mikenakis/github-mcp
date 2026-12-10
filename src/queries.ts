/*
 * [Claude] Runs the read-only queries over the text of a whole repository (search, count, find_files, count_files) on
 * cached copies of its blobs, so that each query fetches from GitHub only the tree and the blobs that changed since the
 * last one.
 */
import { ToolFailure } from "./failure.ts";
import { countFilesResult, findFilesResult, type FieldQuery } from "./field-search.ts";
import { EmptyRepositoryFailure, GitHubRepository, requireReadableSize, type Fetcher, type TreeFile } from "./github.ts";
import { pathMatches, type PathMatches } from "./name-search.ts";
import { countResult, isSearchable, searchResult, type LineQuery } from "./search.ts";
import { repositoryPathFromUserPath } from "./text.ts";

export interface StoredBlob {
	readonly sha: string;
	readonly text: string;
}

/**
 * [Claude] Keeps the cached blobs of one repository across invocations, such as the SQLite storage of a Durable
 * Object.
 */
export interface BlobStore {
	loadAll(): StoredBlob[];
	save( blobs: readonly StoredBlob[] ): void;
	delete( shas: readonly string[] ): void;
}

export class MemoryBlobStore implements BlobStore {
	readonly blobs = new Map<string, StoredBlob>();
	loadAll(): StoredBlob[] { return [ ...this.blobs.values() ]; }
	save( blobs: readonly StoredBlob[] ): void { for( const blob of blobs ) this.blobs.set( blob.sha, blob ); }
	delete( shas: readonly string[] ): void { for( const sha of shas ) this.blobs.delete( sha ); }
}

/**
 * [Claude] A row of the SQLite storage of a Durable Object holds at most 8 MB, so a longer text, which may take up to
 * 3 bytes per character in UTF-8, stays in memory only.
 */
const maximumStoredLength = 2_000_000;

export type QueryRequest =
	| { readonly kind: "search" | "count"; readonly folder: string | undefined; readonly query: LineQuery }
	| { readonly kind: "find_files" | "count_files"; readonly folder: string | undefined; readonly query: FieldQuery };

export interface QueryResult {
	readonly text: string;
	readonly isError: boolean;
}

export interface NewBlob {
	readonly sha: string;
	readonly text: string;
}

/**
 * [Claude] Answers the queries about one repository, keeping a copy of each of its text blobs in memory and in the
 * store, keyed by blob SHA.
 * A blob SHA names one exact content, so a cached blob never goes stale; the tree that each query reads from GitHub
 * says which blobs the branch has now.
 */
export class RepositoryQueries {
	readonly #token: string;
	readonly #fullName: string;
	readonly #fetcher: Fetcher;
	readonly #store: BlobStore;
	#repository: Promise<GitHubRepository> | undefined;
	#blobs: Map<string, StoredBlob> | undefined;
	/** [Claude] The blobs that GitHub reported as binary, which are asked for again only after the next restart. */
	readonly #binaryShas = new Set<string>();

	constructor( token: string, fullName: string, fetcher: Fetcher, store: BlobStore ) {
		this.#token = token;
		this.#fullName = fullName;
		this.#fetcher = fetcher;
		this.#store = store;
	}

	async run( request: QueryRequest ): Promise<QueryResult> {
		try {
			return { text: await this.#run( request ), isError: false };
		} catch( error ) {
			if( !( error instanceof ToolFailure ) )
				console.error( error );
			return { text: error instanceof Error ? error.message : String( error ), isError: true };
		}
	}

	/**
	 * [Claude] Returns the files of the branch, binary files included, whose paths match the glob pattern.
	 * It reads only the tree, never the blobs, and a repository without commits has no files to match.
	 */
	async matchPaths( pattern: string ): Promise<PathMatches> {
		try {
			const snapshot = await ( await this.#openRepository() ).snapshot();
			return pathMatches( snapshot.files.map( file => file.path ), pattern );
		} catch( error ) {
			if( error instanceof EmptyRepositoryFailure )
				return { total: 0, paths: [], error: undefined };
			if( !( error instanceof ToolFailure ) )
				console.error( error );
			return { total: 0, paths: [], error: error instanceof Error ? error.message : String( error ) };
		}
	}

	/**
	 * [Claude] Adds blobs that a commit of this server has just created, so that the next query need not fetch them.
	 */
	remember( blobs: readonly NewBlob[] ): void {
		const cached = this.#cachedBlobs();
		const added = blobs.filter( blob => !cached.has( blob.sha ) ).map( blob => ( { sha: blob.sha, text: blob.text } ) );
		for( const blob of added )
			cached.set( blob.sha, blob );
		this.#store.save( added.filter( blob => blob.text.length <= maximumStoredLength ) );
	}

	async #run( request: QueryRequest ): Promise<string> {
		const repository = await this.#openRepository();
		const folderPath = request.folder === undefined || request.folder.trim() === "" ? undefined
			: repositoryPathFromUserPath( request.folder );
		const snapshot = await repository.snapshot();
		const searchable = snapshot.files.filter( file => isSearchable( file.path ) );
		const wanted = searchable.filter( file =>
			folderPath === undefined || file.path.toLowerCase().startsWith( folderPath.toLowerCase() + "/" ) );
		if( folderPath !== undefined && wanted.length === 0 )
			return `There are no text files under "${folderPath}".`;
		const blobs = await this.#blobsOf( repository, wanted );
		this.#prune( new Set( searchable.map( file => file.sha ) ) );
		const texts = new Map<string, string>();
		for( const [ path, blob ] of blobs )
			texts.set( path, blob.text );
		switch( request.kind ) {
			case "search": return searchResult( texts, request.query );
			case "count": return countResult( texts, request.query );
			case "find_files": return findFilesResult( texts, request.query );
			case "count_files": return countFilesResult( texts, request.query );
		}
	}

	#openRepository(): Promise<GitHubRepository> {
		if( this.#repository === undefined ) {
			const opened = GitHubRepository.open( this.#token, this.#fullName, this.#fetcher );
			this.#repository = opened;
			opened.catch( () => {
				if( this.#repository === opened )
					this.#repository = undefined;
			} );
		}
		return this.#repository;
	}

	#cachedBlobs(): Map<string, StoredBlob> {
		if( this.#blobs === undefined )
			this.#blobs = new Map( this.#store.loadAll().map( blob => [ blob.sha, blob ] ) );
		return this.#blobs;
	}

	/**
	 * [Claude] Returns the cached blob of each file, keyed by path, after fetching from GitHub the blobs that the cache
	 * lacks; binary files are left out.
	 */
	async #blobsOf( repository: GitHubRepository, files: readonly TreeFile[] ): Promise<Map<string, StoredBlob>> {
		requireReadableSize( files );
		const cached = this.#cachedBlobs();
		const missing = [ ...new Set( files.map( file => file.sha ) ) ]
			.filter( sha => !cached.has( sha ) && !this.#binaryShas.has( sha ) );
		if( missing.length > 0 ) {
			const texts = await repository.readBlobTexts( missing );
			const added: StoredBlob[] = [];
			for( const sha of missing ) {
				const text = texts.get( sha );
				if( text === undefined ) {
					this.#binaryShas.add( sha );
					continue;
				}
				const blob = { sha, text };
				cached.set( sha, blob );
				added.push( blob );
			}
			this.#store.save( added.filter( blob => blob.text.length <= maximumStoredLength ) );
		}
		const result = new Map<string, StoredBlob>();
		for( const file of files ) {
			const blob = cached.get( file.sha );
			if( blob !== undefined )
				result.set( file.path, blob );
		}
		return result;
	}

	/**
	 * [Claude] Drops the cached blobs that no text file of the branch has any more, so that the cache holds about one
	 * copy of the repository.
	 */
	#prune( live: ReadonlySet<string> ): void {
		const cached = this.#cachedBlobs();
		const unused = [ ...cached.keys() ].filter( sha => !live.has( sha ) );
		if( unused.length === 0 )
			return;
		for( const sha of unused )
			cached.delete( sha );
		this.#store.delete( unused );
	}
}

/**
 * [Claude] Gives the actions access to the queries and to the cache of each repository, wherever they run: in a
 * Durable Object when deployed, in memory in the tests.
 */
export interface QueryService {
	run( repository: string, request: QueryRequest ): Promise<QueryResult>;
	remember( repository: string, blobs: readonly NewBlob[] ): Promise<void>;
	matchPaths( repository: string, pattern: string ): Promise<PathMatches>;
}

export function repositoryKey( fullName: string ): string {
	return fullName.trim().toLowerCase();
}

/**
 * [Claude] Returns a query service that runs the queries in this invocation, with a cache in memory.
 */
export function localQueryService( token: string, fetcher: Fetcher ): QueryService {
	const queries = new Map<string, RepositoryQueries>();
	function of( repository: string ): RepositoryQueries {
		const key = repositoryKey( repository );
		let found = queries.get( key );
		if( found === undefined ) {
			found = new RepositoryQueries( token, repository, fetcher, new MemoryBlobStore() );
			queries.set( key, found );
		}
		return found;
	}
	return {
		run: ( repository, request ) => of( repository ).run( request ),
		remember: async ( repository, blobs ) => of( repository ).remember( blobs ),
		matchPaths: ( repository, pattern ) => of( repository ).matchPaths( pattern )
	};
}

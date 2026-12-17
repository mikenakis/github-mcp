/*
 * [Claude] Defines the Durable Object that caches the blobs of one repository and runs the queries over them.
 */
import { DurableObject } from "cloudflare:workers";
import type { Environment } from "./environment.ts";
import type { PathMatches } from "./name-search.ts";
import { repositoryKey, RepositoryQueries, type BlobStore, type NewBlob, type QueryRequest, type QueryResult, type QueryService,
	type StoredBlob } from "./queries.ts";

/**
 * [Claude] Returns a query service that runs each query in the Durable Object of its repository, where the blobs of
 * the repository are cached, and that has its own CPU limit, apart from the one of this invocation.
 * The name search over many repositories calls one Durable Object per repository, each of which makes its own
 * requests to GitHub, so that this invocation stays within the 50 requests that the Workers Free plan allows it.
 */
export function durableQueryService( environment: Environment ): QueryService {
	const cacheOf = ( repository: string ) =>
		environment.REPOSITORY_CACHE.get( environment.REPOSITORY_CACHE.idFromName( repositoryKey( repository ) ) );
	return {
		run: ( repository, request ) => cacheOf( repository ).run( repository, request ),
		remember: ( repository, blobs ) => cacheOf( repository ).remember( repository, [ ...blobs ] ),
		matchPaths: ( repository, pattern ) => cacheOf( repository ).matchPaths( repository, pattern )
	};
}

class SqliteBlobStore implements BlobStore {
	readonly #storage: DurableObjectStorage;

	constructor( storage: DurableObjectStorage ) {
		this.#storage = storage;
		// [Claude] Leave alone the column front_matter that older tables may have: nothing reads it, and the rows that
		// `save` writes leave it null.
		storage.sql.exec( "CREATE TABLE IF NOT EXISTS blobs ( sha TEXT PRIMARY KEY, text TEXT NOT NULL )" );
	}

	loadAll(): StoredBlob[] {
		return this.#storage.sql.exec<{ sha: string; text: string }>( "SELECT sha, text FROM blobs" ).toArray()
			.map( row => ( { sha: row.sha, text: row.text } ) );
	}

	save( blobs: readonly StoredBlob[] ): void {
		if( blobs.length === 0 )
			return;
		this.#storage.transactionSync( () => {
			for( const blob of blobs )
				this.#storage.sql.exec( "INSERT OR REPLACE INTO blobs ( sha, text ) VALUES ( ?, ? )", blob.sha, blob.text );
		} );
	}

	delete( shas: readonly string[] ): void {
		if( shas.length === 0 )
			return;
		this.#storage.transactionSync( () => {
			for( const sha of shas )
				this.#storage.sql.exec( "DELETE FROM blobs WHERE sha = ?", sha );
		} );
	}
}

/**
 * [Claude] Caches the blobs of one repository, named by `idFromName` with the key of the repository, and runs the
 * queries over them.
 * A Durable Object keeps its memory between requests while it stays active, so most queries find every blob in
 * memory; after it is evicted, the next query reloads the blobs from its SQLite storage instead of from GitHub.
 */
export class RepositoryCache extends DurableObject<Environment> {
	#queries: RepositoryQueries | undefined;
	#store: SqliteBlobStore | undefined;

	#of( repository: string ): RepositoryQueries {
		this.#store ??= new SqliteBlobStore( this.ctx.storage );
		this.#queries ??= new RepositoryQueries( this.env.GITHUB_TOKEN, repository, ( input, init ) => fetch( input, init ),
			this.#store );
		return this.#queries;
	}

	async run( repository: string, request: QueryRequest ): Promise<QueryResult> {
		return await this.#of( repository ).run( request );
	}

	async remember( repository: string, blobs: NewBlob[] ): Promise<void> {
		this.#of( repository ).remember( blobs );
	}

	async matchPaths( repository: string, pattern: string ): Promise<PathMatches> {
		return await this.#of( repository ).matchPaths( pattern );
	}
}

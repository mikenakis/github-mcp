/*
 * [Claude] Defines the Durable Object that caches the blobs of one repository and runs the queries over them.
 */
import { DurableObject } from "cloudflare:workers";
import type { Environment } from "./environment.ts";
import type { FrontMatter } from "./front-matter.ts";
import { RepositoryQueries, type BlobStore, type NewBlob, type QueryRequest, type QueryResult, type StoredBlob } from "./queries.ts";

class SqliteBlobStore implements BlobStore {
	readonly #storage: DurableObjectStorage;

	constructor( storage: DurableObjectStorage ) {
		this.#storage = storage;
		storage.sql.exec( "CREATE TABLE IF NOT EXISTS blobs ( sha TEXT PRIMARY KEY, text TEXT NOT NULL, front_matter TEXT )" );
	}

	loadAll(): StoredBlob[] {
		const rows = this.#storage.sql.exec<{ sha: string; text: string; front_matter: string | null }>(
			"SELECT sha, text, front_matter FROM blobs" ).toArray();
		return rows.map( row => ( {
			sha: row.sha,
			text: row.text,
			frontMatter: row.front_matter === null ? undefined : JSON.parse( row.front_matter ) as FrontMatter
		} ) );
	}

	save( blobs: readonly StoredBlob[] ): void {
		if( blobs.length === 0 )
			return;
		this.#storage.transactionSync( () => {
			for( const blob of blobs )
				this.#storage.sql.exec( "INSERT OR REPLACE INTO blobs ( sha, text, front_matter ) VALUES ( ?, ?, ? )", blob.sha,
					blob.text, blob.frontMatter === undefined ? null : JSON.stringify( blob.frontMatter ) );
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
}

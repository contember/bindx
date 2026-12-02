/**
 * Access to a real Contember engine running the example project (`packages/example/api`).
 * CI starts one in the browser-test job; locally see `docker-compose.yaml`. The tests skip without it.
 */
import { ActionDispatcher, BatchPersister, ContemberAdapter, ContemberSchemaMutationAdapter, MutationCollector, SchemaRegistry, SnapshotStore, type SchemaNames } from '@contember/bindx'
import { ContentClient } from '@contember/bindx-client'
import { schemaNamesToDef } from '@contember/bindx-react'

const apiUrl = process.env['CONTEMBER_API_URL']
const apiToken = process.env['CONTEMBER_API_TOKEN'] ?? '0000000000000000000000000000000000000000'

export const isEngineAvailable = apiUrl !== undefined

interface GraphQlResponse<T> {
	readonly data?: T
	readonly errors?: readonly { readonly message: string }[]
}

async function post<T>(query: string, variables?: unknown): Promise<GraphQlResponse<T>> {
	const response = await fetch(`${apiUrl}/content/example/live`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', authorization: `Bearer ${apiToken}` },
		body: JSON.stringify({ query, variables }),
	})
	// The response body is the engine's GraphQL envelope.
	const body: GraphQlResponse<T> = await response.json()
	return body
}

/** Runs a query against the engine and fails on any GraphQL error. */
export async function query<T>(text: string): Promise<T> {
	const body = await post<T>(text)
	if (body.errors || body.data === undefined) throw new Error(body.errors?.map(error => error.message).join('; ') ?? 'No data')
	return body.data
}

export interface EngineSession {
	readonly store: SnapshotStore
	readonly dispatcher: ActionDispatcher
	readonly persister: BatchPersister
	/** Variables of every mutation sent, in order. */
	readonly mutations: unknown[]
}

export function createEngineSession(schemaNames: SchemaNames): EngineSession {
	const mutations: unknown[] = []
	const client = {
		async execute<T>(text: string, options?: { readonly variables?: unknown }): Promise<T> {
			if (text.trimStart().startsWith('mutation')) mutations.push(options?.variables)
			const body = await post<T>(text, options?.variables)
			if (body.errors || body.data === undefined) throw new Error(body.errors?.map(error => error.message).join('; ') ?? 'No data')
			return body.data
		},
	}
	const registry = new SchemaRegistry(schemaNamesToDef(schemaNames))
	const store = new SnapshotStore()
	const dispatcher = new ActionDispatcher(store)
	const persister = new BatchPersister(new ContemberAdapter(new ContentClient(client), registry, client), store, dispatcher, {
		mutationCollector: new MutationCollector(store, new ContemberSchemaMutationAdapter(schemaNames)),
		schema: registry,
	})
	return { store, dispatcher, persister, mutations }
}

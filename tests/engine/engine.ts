/**
 * Access to a real Contember engine running the example project (`packages/example/api`).
 * CI starts one in the browser-test job; locally see `docker-compose.yaml`. The tests skip without it.
 */
import { ActionDispatcher, BatchPersister, ContemberAdapter, ContemberSchemaMutationAdapter, MutationCollector, SchemaRegistry, SnapshotStore, type SchemaNames } from '@contember/bindx'
import { ContentClient } from '@contember/bindx-client'
import { schemaNamesToDef } from '@contember/bindx-react'
import { GraphQlClient, type GraphQlClientRequestOptions } from '@contember/graphql-client'

const apiUrl = process.env['CONTEMBER_API_URL']

export const isEngineAvailable = apiUrl !== undefined

const client = new GraphQlClient({
	url: `${apiUrl}/content/example/live`,
	apiToken: process.env['CONTEMBER_API_TOKEN'] ?? '0000000000000000000000000000000000000000',
})

/** Runs a query against the engine; a GraphQL error throws. */
export async function query<T>(text: string): Promise<T> {
	return await client.execute<T>(text)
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
	const recordingClient = {
		async execute<T>(text: string, options?: GraphQlClientRequestOptions): Promise<T> {
			if (text.trimStart().startsWith('mutation')) mutations.push(options?.variables)
			return await client.execute<T>(text, options)
		},
	}
	const registry = new SchemaRegistry(schemaNamesToDef(schemaNames))
	const store = new SnapshotStore()
	const dispatcher = new ActionDispatcher(store)
	const persister = new BatchPersister(new ContemberAdapter(new ContentClient(recordingClient), registry, recordingClient), store, dispatcher, {
		mutationCollector: new MutationCollector(store, new ContemberSchemaMutationAdapter(schemaNames)),
		schema: registry,
	})
	return { store, dispatcher, persister, mutations }
}

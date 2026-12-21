/**
 * An entity created with a caller-provided id (a client UUID) is new until its
 * create succeeds: "new" follows what the server has confirmed, not the id's shape.
 */
import { describe, expect, test } from 'bun:test'
import {
	ActionDispatcher,
	BatchPersister,
	ContemberSchemaMutationAdapter,
	EntityHandle,
	HasManyListHandle,
	MutationCollector,
	SchemaRegistry,
	SnapshotStore,
	type BackendAdapter,
	type SchemaNames,
} from '@contember/bindx'
import { schemaNamesToDef } from '@contember/bindx-react'

const CLIENT_ID = '0b6f1f4e-3a5c-4d8e-9f21-7c4b2a1d9e05'

const schema: SchemaNames = {
	entities: {
		Article: {
			name: 'Article',
			scalars: ['id', 'title'],
			fields: {
				id: { type: 'column' },
				title: { type: 'column' },
			},
		},
		Author: {
			name: 'Author',
			scalars: ['id'],
			fields: {
				id: { type: 'column' },
				articles: { type: 'many', entity: 'Article' },
			},
		},
	},
	enums: {},
}

function createAdapter(createResult: { ok: boolean }): BackendAdapter {
	return {
		query: () => Promise.resolve([]),
		persist: (_entityType, entityId) => Promise.resolve({ ok: true, data: { id: entityId } }),
		create: (_entityType, data) => Promise.resolve(
			createResult.ok
				? { ok: true, data: { ...data } }
				: { ok: false, errorMessage: 'rejected' },
		),
		delete: () => Promise.resolve({ ok: true }),
	}
}

function createPersister(store: SnapshotStore, createResult: { ok: boolean }): BatchPersister {
	return new BatchPersister(createAdapter(createResult), store, new ActionDispatcher(store), {
		mutationCollector: new MutationCollector(store, new ContemberSchemaMutationAdapter(schema)),
	})
}

describe('isNewEntity with a caller-provided id', () => {
	test('an entity created with a client UUID is new and has no persisted id', () => {
		const store = new SnapshotStore()
		const id = store.createEntity('Article', { id: CLIENT_ID, title: 'Draft' })

		expect(id).toBe(CLIENT_ID)
		expect(store.isNewEntity('Article', id)).toBe(true)
		expect(store.getPersistedId('Article', id)).toBeNull()
	})

	test('the entity handle reports it as new', () => {
		const store = new SnapshotStore()
		const dispatcher = new ActionDispatcher(store)
		store.createEntity('Article', { id: CLIENT_ID, title: 'Draft' })
		const handle = EntityHandle.create(CLIENT_ID, 'Article', store, dispatcher, new SchemaRegistry(schemaNamesToDef(schema)))

		expect(handle.$isNew).toBe(true)
		expect(handle.$persistedId).toBeNull()
	})

	test('an item added to a has-many with a client UUID is new', () => {
		const store = new SnapshotStore()
		const dispatcher = new ActionDispatcher(store)
		const registry = new SchemaRegistry(schemaNamesToDef(schema))
		store.setEntityData('Author', 'author-1', { id: 'author-1' }, true)
		store.getOrCreateHasMany('Author', 'author-1', 'articles', [])
		const articles = HasManyListHandle.create<{ id: string }>('Author', 'author-1', 'articles', 'Article', store, dispatcher, registry)

		const id = articles.add({ id: CLIENT_ID })
		const item = EntityHandle.create(id, 'Article', store, dispatcher, registry)

		expect(id).toBe(CLIENT_ID)
		expect(item.$isNew).toBe(true)
		expect(item.$persistedId).toBeNull()
	})

	test('it stops being new once the create succeeds', async () => {
		const store = new SnapshotStore()
		store.createEntity('Article', { id: CLIENT_ID, title: 'Draft' })

		const result = await createPersister(store, { ok: true }).persistAll()

		expect(result.success).toBe(true)
		expect(store.isNewEntity('Article', CLIENT_ID)).toBe(false)
		expect(store.getPersistedId('Article', CLIENT_ID)).toBe(CLIENT_ID)
	})

	test('it stays new when the create fails', async () => {
		const store = new SnapshotStore()
		store.createEntity('Article', { id: CLIENT_ID, title: 'Draft' })

		const result = await createPersister(store, { ok: false }).persistAll()

		expect(result.success).toBe(false)
		expect(store.isNewEntity('Article', CLIENT_ID)).toBe(true)
		expect(store.getPersistedId('Article', CLIENT_ID)).toBeNull()
	})

	test('a loaded entity and an id the store does not hold are not new', () => {
		const store = new SnapshotStore()
		store.setEntityData('Article', 'server-1', { id: 'server-1', title: 'Loaded' }, true)

		expect(store.isNewEntity('Article', 'server-1')).toBe(false)
		expect(store.getPersistedId('Article', 'server-1')).toBe('server-1')
		expect(store.isNewEntity('Article', 'server-2')).toBe(false)
		expect(store.getPersistedId('Article', 'server-2')).toBe('server-2')
	})
})

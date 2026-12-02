import { beforeEach, describe, expect, test } from 'bun:test'
import {
	ActionDispatcher,
	BatchPersister,
	ContemberSchemaMutationAdapter,
	MutationCollector,
	SnapshotStore,
	type BackendAdapter,
	type SchemaNames,
} from '@contember/bindx'

/**
 * `Page.publishedRevision` and `Revision.page` point back at each other, which is an
 * ordinary shape for a schema that keeps a pointer to the currently live version.
 */
const schema: SchemaNames = {
	entities: {
		Page: {
			name: 'Page',
			scalars: ['id', 'title'],
			fields: {
				id: { type: 'column' },
				title: { type: 'column' },
				publishedRevision: { type: 'one', entity: 'Revision' },
				revisions: { type: 'many', entity: 'Revision', relationKind: 'manyHasMany' },
			},
		},
		Revision: {
			name: 'Revision',
			scalars: ['id', 'name'],
			fields: {
				id: { type: 'column' },
				name: { type: 'column' },
				page: { type: 'one', entity: 'Page' },
			},
		},
	},
	enums: {},
}

interface PersistCall {
	readonly entityType: string
	readonly entityId: string
	readonly changes: Record<string, unknown>
}

function isCreateOperation(value: unknown): value is { readonly create: Record<string, unknown> } {
	return typeof value === 'object' && value !== null && 'create' in value && typeof value.create === 'object' && value.create !== null
}

/** Records every write; a create is echoed with an id for itself and each create nested in it. */
function createAdapter(calls: PersistCall[]): BackendAdapter {
	let createdCount = 0
	const echoCreated = (data: Record<string, unknown>): Record<string, unknown> => {
		createdCount++
		const node: Record<string, unknown> = { id: `created-${createdCount}` }
		const echo = (value: unknown): unknown => isCreateOperation(value) ? echoCreated(value.create) : value
		for (const [key, value] of Object.entries(data)) {
			node[key] = Array.isArray(value) ? value.map(echo) : echo(value)
		}
		return node
	}
	return {
		query: () => Promise.resolve([]),
		persist: (entityType, entityId, changes) => {
			calls.push({ entityType, entityId, changes })
			return Promise.resolve({ ok: true, data: { id: entityId } })
		},
		create: (entityType, data) => {
			calls.push({ entityType, entityId: 'new', changes: data })
			return Promise.resolve({ ok: true, data: echoCreated(data) })
		},
		delete: () => Promise.resolve({ ok: true }),
	}
}

function connect(store: SnapshotStore, entityType: string, entityId: string, fieldName: string, targetId: string): void {
	store.getOrCreateRelation(entityType, entityId, fieldName, {
		currentId: targetId,
		serverId: targetId,
		state: 'connected',
		serverState: 'connected',
		placeholderData: {},
	})
}

/**
 * Collecting an update walks unchanged hasOne targets looking for nested changes. With a
 * relation cycle in the schema that walk revisits an entity already on the stack, and
 * without a guard it recurses until `RangeError: Maximum call stack size exceeded` — the
 * persist then rejects, so nothing reaches the server and the store stays dirty.
 */
describe('relation cycles during collection', () => {
	let store: SnapshotStore
	let dispatcher: ActionDispatcher
	let calls: PersistCall[]
	let persister: BatchPersister

	beforeEach(() => {
		store = new SnapshotStore()
		dispatcher = new ActionDispatcher(store)
		calls = []
		persister = new BatchPersister(createAdapter(calls), store, dispatcher, {
			mutationCollector: new MutationCollector(store, new ContemberSchemaMutationAdapter(schema)),
		})

		store.setEntityData('Page', 'page-1', { id: 'page-1', title: 'Page' }, true)
		store.setEntityData('Revision', 'rev-draft', { id: 'rev-draft', name: 'Draft' }, true)
		store.setEntityData('Revision', 'rev-published', { id: 'rev-published', name: 'Published' }, true)

		connect(store, 'Revision', 'rev-draft', 'page', 'page-1')
		connect(store, 'Page', 'page-1', 'publishedRevision', 'rev-published')
		connect(store, 'Revision', 'rev-published', 'page', 'page-1')
	})

	test('an update through a hasOne cycle persists instead of overflowing the stack', async () => {
		store.setFieldValue('Revision', 'rev-draft', ['name'], 'Renamed draft')

		const result = await persister.persistAll()

		expect(result.success).toBe(true)
		expect(calls).toHaveLength(1)
		expect(calls[0]?.entityType).toBe('Revision')
		expect(calls[0]?.entityId).toBe('rev-draft')
		expect(calls[0]?.changes).toEqual({ name: 'Renamed draft' })
	})

	test('a real change on the far side of the cycle still travels with its parent', async () => {
		store.setFieldValue('Revision', 'rev-draft', ['name'], 'Renamed draft')
		store.setFieldValue('Page', 'page-1', ['title'], 'Renamed page')

		const result = await persister.persistAll()

		expect(result.success).toBe(true)
		const revisionCall = calls.find(call => call.entityId === 'rev-draft')
		const pageCall = calls.find(call => call.entityId === 'page-1')
		expect(revisionCall?.changes).toEqual({ name: 'Renamed draft' })
		expect(pageCall?.changes).toEqual({ title: 'Renamed page' })
	})

	/**
	 * `collectFieldsData` is the other public entry into relation collection. Nothing in
	 * the persist pipeline routes through it today — `BatchPersister` has its own
	 * scalar-only variant for a fields scope — so it needs its own coverage.
	 */
	test('collectFieldsData walks into the cycle and terminates', () => {
		const collector = new MutationCollector(store, new ContemberSchemaMutationAdapter(schema))
		store.setFieldValue('Revision', 'rev-published', ['name'], 'Renamed published')

		const data = collector.collectFieldsData('Revision', 'rev-draft', ['page'])

		expect(data).toEqual({
			page: { update: { publishedRevision: { update: { name: 'Renamed published' } } } },
		})
	})

	test('should create a new page and its new revision pointing back at it once, the pointer back in a follow-up', async () => {
		const pageId = store.createEntity('Page', { title: 'New page' })
		const revisionId = store.createEntity('Revision', { name: 'New revision' })
		store.getOrCreateRelation('Page', pageId, 'publishedRevision', {
			currentId: revisionId,
			serverId: null,
			state: 'connected',
			serverState: 'disconnected',
			placeholderData: {},
		})
		store.getOrCreateRelation('Revision', revisionId, 'page', {
			currentId: pageId,
			serverId: null,
			state: 'connected',
			serverState: 'disconnected',
			placeholderData: {},
		})

		const result = await persister.persistAll()

		expect(result.success).toBe(true)
		// The revision's pointer back at the page being created cannot be nested in it; it follows.
		expect(calls).toEqual([
			{ entityType: 'Page', entityId: 'new', changes: { title: 'New page', publishedRevision: { create: { name: 'New revision' } } } },
			{ entityType: 'Revision', entityId: 'created-2', changes: { page: { connect: { id: 'created-1' } } } },
		])
		expect((await persister.persistAll()).results).toEqual([])
	})
	const linkPageAndRevision = (pageId: string, revisionId: string): void => {
		store.addToHasMany('Page', pageId, 'revisions', revisionId)
		store.getOrCreateRelation('Revision', revisionId, 'page', {
			currentId: pageId,
			serverId: null,
			state: 'connected',
			serverState: 'disconnected',
			placeholderData: {},
		})
	}

	test('should create a new page listing its new revision that points back at it once, the pointer back in a follow-up', async () => {
		const pageId = store.createEntity('Page', { title: 'New page' })
		const revisionId = store.createEntity('Revision', { name: 'New revision' })
		linkPageAndRevision(pageId, revisionId)

		const result = await persister.persistAll()

		expect(result.success).toBe(true)
		expect(calls).toEqual([
			{ entityType: 'Page', entityId: 'new', changes: { title: 'New page', revisions: [{ create: { name: 'New revision' }, alias: revisionId }] } },
			{ entityType: 'Revision', entityId: 'created-2', changes: { page: { connect: { id: 'created-1' } } } },
		])
		expect((await persister.persistAll()).results).toEqual([])
	})

	test('should create a new revision with its new page listing it once, the list entry in a follow-up', async () => {
		const revisionId = store.createEntity('Revision', { name: 'New revision' })
		const pageId = store.createEntity('Page', { title: 'New page' })
		linkPageAndRevision(pageId, revisionId)

		const result = await persister.persistAll()

		expect(result.success).toBe(true)
		expect(calls).toEqual([
			{ entityType: 'Revision', entityId: 'new', changes: { name: 'New revision', page: { create: { title: 'New page' } } } },
			{ entityType: 'Page', entityId: 'created-2', changes: { revisions: [{ connect: { id: 'created-1' }, alias: 'created-1' }] } },
		])
		expect((await persister.persistAll()).results).toEqual([])
	})
})

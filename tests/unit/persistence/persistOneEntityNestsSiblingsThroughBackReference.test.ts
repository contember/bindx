// Regression test for https://github.com/contember/bindx/issues/201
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
 * `Session.attachments` (one-has-many) and its owning side `Attachment.session` — the shape of
 * any ordered list of children, e.g. attachments with a `displayOrder` the UI renumbers.
 */
const schema: SchemaNames = {
	entities: {
		Session: {
			name: 'Session',
			scalars: ['id', 'title'],
			fields: {
				id: { type: 'column' },
				title: { type: 'column' },
				attachments: { type: 'many', entity: 'Attachment', relationKind: 'oneHasMany', inverse: 'session' },
			},
		},
		Attachment: {
			name: 'Attachment',
			scalars: ['id', 'displayOrder'],
			fields: {
				id: { type: 'column' },
				displayOrder: { type: 'column' },
				session: { type: 'one', entity: 'Session', inverse: 'attachments' },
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

function createAdapter(calls: PersistCall[]): BackendAdapter {
	return {
		query: () => Promise.resolve([]),
		persist: (entityType, entityId, changes) => {
			calls.push({ entityType, entityId, changes })
			return Promise.resolve({ ok: true, data: { id: entityId } })
		},
		create: (_entityType, data) => Promise.resolve({ ok: true, data: { id: 'created-1', ...data } }),
		delete: () => Promise.resolve({ ok: true }),
	}
}

/**
 * Persisting one entity by id walks its unchanged has-one (`Attachment.session`) and from there
 * the parent's has-many (`Session.attachments`), so a dirty sibling rides along as
 * `session: { update: { attachments: [{ update: … }] } }`. Contember types the nested update of
 * a relation without its own inverse side (`SessionWithoutAttachmentsUpdateInput`), so the
 * server rejects the whole mutation as invalid GraphQL, and every per-row persist of a
 * renumbered list fails.
 */
describe('persisting one entity of a has-many list', () => {
	let store: SnapshotStore
	let calls: PersistCall[]
	let persister: BatchPersister

	beforeEach(() => {
		store = new SnapshotStore()
		const dispatcher = new ActionDispatcher(store)
		calls = []
		persister = new BatchPersister(createAdapter(calls), store, dispatcher, {
			mutationCollector: new MutationCollector(store, new ContemberSchemaMutationAdapter(schema)),
		})

		store.setEntityData('Session', 'session-1', { id: 'session-1', title: 'Session' }, true)
		store.setEntityData('Attachment', 'att-a', { id: 'att-a', displayOrder: 0 }, true)
		store.setEntityData('Attachment', 'att-b', { id: 'att-b', displayOrder: 1 }, true)
		store.getOrCreateHasMany('Session', 'session-1', 'attachments', ['att-a', 'att-b'])
		for (const id of ['att-a', 'att-b']) {
			store.getOrCreateRelation('Attachment', id, 'session', {
				currentId: 'session-1',
				serverId: 'session-1',
				state: 'connected',
				serverState: 'connected',
				placeholderData: {},
			})
		}
	})

	test('should not nest a dirty sibling through the inverse side when persisting one entity by id', async () => {
		// Swap the two rows, as a "move up" in an ordered list does.
		store.setFieldValue('Attachment', 'att-a', ['displayOrder'], 1)
		store.setFieldValue('Attachment', 'att-b', ['displayOrder'], 0)

		const result = await persister.persist('Attachment', 'att-a')

		expect(result.success).toBe(true)
		expect(calls).toHaveLength(1)
		expect(calls[0]?.entityId).toBe('att-a')
		expect(calls[0]?.changes).toEqual({ displayOrder: 1 })
	})

	test('should leave the sibling dirty and send it by its own persist', async () => {
		store.setFieldValue('Attachment', 'att-a', ['displayOrder'], 1)
		store.setFieldValue('Attachment', 'att-b', ['displayOrder'], 0)

		await persister.persist('Attachment', 'att-a')

		expect(store.getDirtyFields('Attachment', 'att-a')).toEqual([])
		expect(store.getDirtyFields('Attachment', 'att-b')).toEqual(['displayOrder'])

		const result = await persister.persist('Attachment', 'att-b')

		expect(result.success).toBe(true)
		expect(calls.map(call => [call.entityId, call.changes])).toEqual([
			['att-a', { displayOrder: 1 }],
			['att-b', { displayOrder: 0 }],
		])
		expect(store.getDirtyFields('Attachment', 'att-b')).toEqual([])
	})

	test('should still send the parent\'s own changes through the has-one, without its inverse side', async () => {
		store.setFieldValue('Session', 'session-1', ['title'], 'Renamed')
		store.setFieldValue('Attachment', 'att-a', ['displayOrder'], 1)
		store.setFieldValue('Attachment', 'att-b', ['displayOrder'], 0)

		await persister.persist('Attachment', 'att-a')

		expect(calls.map(call => call.changes)).toEqual([
			{ displayOrder: 1, session: { update: { title: 'Renamed' } } },
		])
		expect(store.getDirtyFields('Session', 'session-1')).toEqual([])
		expect(store.getDirtyFields('Attachment', 'att-b')).toEqual(['displayOrder'])
	})

	test('should leave an item added to the parent\'s list pending for the parent\'s own persist', async () => {
		store.setFieldValue('Session', 'session-1', ['title'], 'Renamed')
		store.setFieldValue('Attachment', 'att-a', ['displayOrder'], 1)
		const added = store.createEntity('Attachment', { displayOrder: 2 })
		store.addToHasMany('Session', 'session-1', 'attachments', added)

		await persister.persist('Attachment', 'att-a')

		expect(calls.map(call => call.changes)).toEqual([
			{ displayOrder: 1, session: { update: { title: 'Renamed' } } },
		])
		expect(store.getHasMany('Session', 'session-1', 'attachments')?.plannedAdditions.get(added)).toBe('created')
	})
})

const oneHasOneSchema: SchemaNames = {
	entities: {
		Owner: {
			name: 'Owner',
			scalars: ['id', 'name'],
			fields: {
				id: { type: 'column' },
				name: { type: 'column' },
				profile: { type: 'one', entity: 'Profile', inverse: 'owner' },
			},
		},
		Profile: {
			name: 'Profile',
			scalars: ['id', 'bio'],
			fields: {
				id: { type: 'column' },
				bio: { type: 'column' },
				owner: { type: 'one', entity: 'Owner', inverse: 'profile' },
			},
		},
	},
	enums: {},
}

describe('persisting one side of a one-has-one relation', () => {
	test('should nest the other side\'s update without its inverse field and leave that field pending', async () => {
		const store = new SnapshotStore()
		const calls: PersistCall[] = []
		const persister = new BatchPersister(createAdapter(calls), store, new ActionDispatcher(store), {
			mutationCollector: new MutationCollector(store, new ContemberSchemaMutationAdapter(oneHasOneSchema)),
		})
		store.setEntityData('Owner', 'owner-1', { id: 'owner-1', name: 'Owner' }, true)
		store.setEntityData('Profile', 'profile-1', { id: 'profile-1', bio: 'Bio' }, true)
		store.getOrCreateRelation('Owner', 'owner-1', 'profile', {
			currentId: 'profile-1', serverId: 'profile-1', state: 'connected', serverState: 'connected', placeholderData: {},
		})
		store.getOrCreateRelation('Profile', 'profile-1', 'owner', {
			currentId: 'owner-1', serverId: 'owner-1', state: 'connected', serverState: 'connected', placeholderData: {},
		})

		store.setFieldValue('Owner', 'owner-1', ['name'], 'Renamed')
		store.setFieldValue('Profile', 'profile-1', ['bio'], 'New bio')
		store.setRelation('Profile', 'profile-1', 'owner', { currentId: null, state: 'disconnected' })

		await persister.persist('Owner', 'owner-1')
		await persister.persist('Profile', 'profile-1')

		expect(calls.map(call => [call.entityId, call.changes])).toEqual([
			['owner-1', { name: 'Renamed', profile: { update: { bio: 'New bio' } } }],
			['profile-1', { owner: { disconnect: true } }],
		])
	})
})

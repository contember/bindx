import { beforeEach, describe, expect, test } from 'bun:test'
import {
	ActionDispatcher,
	BatchPersister,
	ContemberSchemaMutationAdapter,
	MutationCollector,
	SchemaRegistry,
	SnapshotStore,
	deleteRelation,
	removeFromList,
	type BackendAdapter,
	type SchemaNames,
} from '@contember/bindx'
import { schemaNamesToDef } from '@contember/bindx-react'

/**
 * `Content.references` (one-has-many) whose rows own a `link` (many-has-one, set null on delete):
 * deleting a row does not delete the link it points at, so the client deletes that link explicitly.
 */
const schema: SchemaNames = {
	entities: {
		Content: {
			name: 'Content',
			scalars: ['id'],
			fields: {
				id: { type: 'column' },
				references: { type: 'many', entity: 'ContentReference', relationKind: 'oneHasMany', inverse: 'content' },
			},
		},
		ContentReference: {
			name: 'ContentReference',
			scalars: ['id', 'type'],
			fields: {
				id: { type: 'column' },
				type: { type: 'column' },
				content: { type: 'one', entity: 'Content', inverse: 'references' },
				link: { type: 'one', entity: 'WebsiteLink', nullable: true, inverse: 'contentReferenceLinks' },
			},
		},
		WebsiteLink: {
			name: 'WebsiteLink',
			scalars: ['id', 'externalTarget'],
			fields: {
				id: { type: 'column' },
				externalTarget: { type: 'column' },
				contentReferenceLinks: { type: 'many', entity: 'ContentReference', relationKind: 'oneHasMany', inverse: 'link' },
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

describe('deleting a loaded row of a has-many whose has-one target is deleted too', () => {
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

		store.setEntityData('Content', 'content-1', { id: 'content-1' }, true)
		store.setEntityData('ContentReference', 'ref-1', { id: 'ref-1', type: 'anchor' }, true)
		store.setEntityData('WebsiteLink', 'link-1', { id: 'link-1', externalTarget: 'https://example.com/' }, true)
		store.getOrCreateHasMany('Content', 'content-1', 'references', ['ref-1'])
		store.getOrCreateRelation('ContentReference', 'ref-1', 'link', {
			currentId: 'link-1', serverId: 'link-1', state: 'connected', serverState: 'connected', placeholderData: {},
		})
	})

	test('should delete the has-one target in the same mutation, before the row goes', async () => {
		dispatcher.dispatch(deleteRelation('ContentReference', 'ref-1', 'link'))
		dispatcher.dispatch(removeFromList('Content', 'content-1', 'references', 'ref-1', 'delete'))

		const result = await persister.persistAll()

		expect(result.success).toBe(true)
		expect(calls.map(call => [call.entityType, call.entityId, call.changes])).toEqual([
			['Content', 'content-1', {
				references: [
					{ update: { by: { id: 'ref-1' }, data: { link: { delete: true } } }, alias: 'ref-1' },
					{ delete: { id: 'ref-1' }, alias: 'ref-1' },
				],
			}],
		])
	})

	test('should leave nothing pending after the save', async () => {
		dispatcher.dispatch(deleteRelation('ContentReference', 'ref-1', 'link'))
		dispatcher.dispatch(removeFromList('Content', 'content-1', 'references', 'ref-1', 'delete'))

		await persister.persistAll()
		const again = await persister.persistAll()

		expect(again.results).toEqual([])
		expect(calls).toHaveLength(1)
	})

	test('should drop the deleted has-one target from the store after the save', async () => {
		dispatcher.dispatch(deleteRelation('ContentReference', 'ref-1', 'link'))
		dispatcher.dispatch(removeFromList('Content', 'content-1', 'references', 'ref-1', 'delete'))

		await persister.persistAll()

		expect(store.hasEntity('ContentReference', 'ref-1')).toBe(false)
		expect(store.hasEntity('WebsiteLink', 'link-1')).toBe(false)
	})

	test('should put a server error of the has-one delete on the deleted row, not on a remaining one', async () => {
		store.setEntityData('ContentReference', 'ref-2', { id: 'ref-2', type: 'anchor' }, true)
		store.getOrCreateHasMany('Content', 'content-1', 'references', ['ref-1', 'ref-2'])
		const rejecting: BackendAdapter = {
			...createAdapter(calls),
			// Like Contember: the error path names the op by its position and echoes the alias it was sent with.
			persist: (entityType, entityId, changes) => {
				calls.push({ entityType, entityId, changes })
				const operations = Array.isArray(changes['references']) ? changes['references'] : []
				const first: unknown = operations[0]
				const alias = typeof first === 'object' && first !== null && 'alias' in first && typeof first.alias === 'string' ? first.alias : null
				return Promise.resolve({
					ok: false,
					mutationResult: {
						ok: false,
						errorMessage: null,
						validation: { valid: true, errors: [] },
						errors: [{
							paths: [[{ field: 'references' }, { index: 0, alias }, { field: 'link' }]],
							message: 'Cannot delete the link',
							type: 'ForeignKeyConstraintViolation',
						}],
					},
				})
			},
		}
		const rejectingPersister = new BatchPersister(rejecting, store, dispatcher, {
			mutationCollector: new MutationCollector(store, new ContemberSchemaMutationAdapter(schema)),
			schema: new SchemaRegistry(schemaNamesToDef(schema)),
		})
		dispatcher.dispatch(deleteRelation('ContentReference', 'ref-1', 'link'))
		dispatcher.dispatch(removeFromList('Content', 'content-1', 'references', 'ref-1', 'delete'))

		await rejectingPersister.persistAll()

		expect(store.getRelationErrors('ContentReference', 'ref-1', 'link').map(error => error.message)).toEqual(['Cannot delete the link'])
		expect(store.getRelationErrors('ContentReference', 'ref-2', 'link')).toEqual([])
	})

	test('should send the has-one delete with the row\'s own update when the row is only disconnected', async () => {
		dispatcher.dispatch(deleteRelation('ContentReference', 'ref-1', 'link'))
		dispatcher.dispatch(removeFromList('Content', 'content-1', 'references', 'ref-1', 'disconnect'))

		await persister.persistAll()

		expect(calls.map(call => [call.entityType, call.entityId, call.changes])).toContainEqual(
			['ContentReference', 'ref-1', { link: { delete: true } }],
		)
		expect(JSON.stringify(calls.find(call => call.entityType === 'Content')?.changes)).not.toContain('"link"')
	})
})

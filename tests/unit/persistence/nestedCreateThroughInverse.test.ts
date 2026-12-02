/**
 * Contember types a nested create without the field it is nested through
 * (`SectionWithoutChildrenCreateInput`). What that field holds on a new entity goes out once the
 * entity has a server id; a has-one back to the entity it is nested in is made by the nesting.
 */
import { beforeEach, describe, expect, test } from 'bun:test'
import {
	ActionDispatcher,
	BatchPersister,
	ContemberSchemaMutationAdapter,
	MutationCollector,
	SchemaRegistry,
	SnapshotStore,
	addToList,
	connectRelation,
	setField,
} from '@contember/bindx'
import { schemaNamesToDef } from '@contember/bindx-react'
import { type AdapterCall, MiniEngine, createEngineAdapter, schema } from './miniContemberEngine.js'

describe('a create nested through the inverse side of a relation', () => {
	let store: SnapshotStore
	let dispatcher: ActionDispatcher
	let engine: MiniEngine
	let calls: AdapterCall[]
	let persister: BatchPersister

	beforeEach(() => {
		store = new SnapshotStore()
		dispatcher = new ActionDispatcher(store)
		engine = new MiniEngine(new Set())
		calls = []
		persister = new BatchPersister(createEngineAdapter(engine, calls, []), store, dispatcher, {
			mutationCollector: new MutationCollector(store, new ContemberSchemaMutationAdapter(schema)),
			schema: new SchemaRegistry(schemaNamesToDef(schema)),
		})
		engine.seed('Website', 'website-1', { name: 'Website' })
		store.setEntityData('Website', 'website-1', { id: 'website-1', name: 'Website' }, true)
		store.getOrCreateHasMany('Website', 'website-1', 'sections', [])
	})

	const newSection = (name: string): string => {
		const id = store.createEntity('Section', { name })
		dispatcher.dispatch(connectRelation('Section', id, 'website', 'website-1', 'Website'))
		return id
	}

	const rowNamed = (name: string): { readonly id: string; readonly parent: unknown } => {
		const row = [...engine.rows.values()].find(item => item.entity === 'Section' && item.values.get('name') === name)
		if (!row) throw new Error(`No section named ${name}`)
		return { id: row.id, parent: row.values.get('parent') }
	}

	test('should create a new parent\'s other new child after the parent has a server id', async () => {
		const mid = newSection('Mid')
		const kid = newSection('Kid')
		dispatcher.dispatch(addToList('Section', mid, 'children', 'Section', kid))
		const leaf = newSection('Leaf')
		dispatcher.dispatch(connectRelation('Section', leaf, 'parent', mid, 'Section'))

		const result = await persister.persistAll()

		expect(result.results.filter(item => !item.success).map(item => item.error?.message)).toEqual([])
		expect(result.success).toBe(true)
		expect(rowNamed('Leaf').parent).toBe(rowNamed('Mid').id)
		expect(rowNamed('Kid').parent).toBe(rowNamed('Mid').id)
		expect(calls.map(call => call.entityType)).toEqual(['Section', 'Section'])
		expect(calls[0]?.data['parent']).toEqual({ create: { name: 'Mid', website: { connect: { id: 'website-1' } } } })
		expect(store.getPersistedId('Section', kid)).toBe(rowNamed('Kid').id)
		expect((await persister.persistAll()).results).toEqual([])
	})

	test('should leave the deferred child pending when the first mutation fails', async () => {
		const mid = store.createEntity('Section', { name: 'BAD' })
		dispatcher.dispatch(connectRelation('Section', mid, 'website', 'website-1', 'Website'))
		const kid = newSection('Kid')
		dispatcher.dispatch(addToList('Section', mid, 'children', 'Section', kid))
		const leaf = newSection('Leaf')
		dispatcher.dispatch(connectRelation('Section', leaf, 'parent', mid, 'Section'))

		const result = await persister.persistAll()

		expect(result.success).toBe(false)
		expect(calls).toHaveLength(1)
		expect(engine.rows.size).toBe(1)
		expect(store.existsOnServer('Section', kid)).toBe(false)
		expect(store.getHasMany('Section', mid, 'children')?.plannedAdditions.get(kid)).toBe('created')
	})

	test('should keep the first mutation and leave the deferred child pending when the follow-up fails', async () => {
		const mid = newSection('Mid')
		const kid = newSection('BAD')
		dispatcher.dispatch(addToList('Section', mid, 'children', 'Section', kid))
		const leaf = newSection('Leaf')
		dispatcher.dispatch(connectRelation('Section', leaf, 'parent', mid, 'Section'))

		const result = await persister.persistAll()

		expect(result.success).toBe(false)
		expect(calls).toHaveLength(2)
		expect(rowNamed('Leaf').parent).toBe(rowNamed('Mid').id)
		expect(store.existsOnServer('Section', kid)).toBe(false)
		expect(store.getPersistedId('Section', mid)).toBe(rowNamed('Mid').id)

		dispatcher.dispatch(setField('Section', kid, ['name'], 'Kid'))
		const retry = await persister.persistAll()

		expect(retry.success).toBe(true)
		expect(rowNamed('Kid').parent).toBe(rowNamed('Mid').id)
		expect((await persister.persistAll()).results).toEqual([])
	})

	test('should create the deferred child with its has-one back to the new parent set on both sides', async () => {
		const mid = newSection('Mid')
		const kid = newSection('Kid')
		dispatcher.dispatch(addToList('Section', mid, 'children', 'Section', kid))
		dispatcher.dispatch(connectRelation('Section', kid, 'parent', mid, 'Section'))
		const leaf = newSection('Leaf')
		dispatcher.dispatch(connectRelation('Section', leaf, 'parent', mid, 'Section'))

		const result = await persister.persistAll()

		expect(result.results.filter(item => !item.success).map(item => item.error?.message)).toEqual([])
		expect(calls).toHaveLength(2)
		expect(rowNamed('Leaf').parent).toBe(rowNamed('Mid').id)
		expect(rowNamed('Kid').parent).toBe(rowNamed('Mid').id)
		expect((await persister.persistAll()).results).toEqual([])
	})

	test('should create a new parent and its new child pointing back at it in one call, in either order', async () => {
		const addFirst = newSection('AddFirst')
		const addFirstKid = newSection('AddFirstKid')
		dispatcher.dispatch(addToList('Section', addFirst, 'children', 'Section', addFirstKid))
		dispatcher.dispatch(connectRelation('Section', addFirstKid, 'parent', addFirst, 'Section'))
		const pointFirst = newSection('PointFirst')
		const pointFirstKid = newSection('PointFirstKid')
		dispatcher.dispatch(connectRelation('Section', pointFirstKid, 'parent', pointFirst, 'Section'))
		dispatcher.dispatch(addToList('Section', pointFirst, 'children', 'Section', pointFirstKid))

		const result = await persister.persistAll()

		expect(result.results.filter(item => !item.success).map(item => item.error?.message)).toEqual([])
		expect(calls).toHaveLength(2)
		expect(rowNamed('AddFirstKid').parent).toBe(rowNamed('AddFirst').id)
		expect(rowNamed('PointFirstKid').parent).toBe(rowNamed('PointFirst').id)
		expect(engine.rows.size).toBe(5)
		expect((await persister.persistAll()).results).toEqual([])
	})

	test('should create a list item whose has-one names the list owner in the owner\'s mutation alone', async () => {
		const item = store.createEntity('Section', { name: 'Item' })
		dispatcher.dispatch(addToList('Website', 'website-1', 'sections', 'Section', item))
		dispatcher.dispatch(connectRelation('Section', item, 'website', 'website-1', 'Website'))

		const result = await persister.persistAll()

		expect(result.success).toBe(true)
		expect(calls).toHaveLength(1)
		expect(calls[0]?.data).toEqual({ sections: [{ create: { name: 'Item' }, alias: item }] })
		expect((await persister.persistAll()).results).toEqual([])
	})
})

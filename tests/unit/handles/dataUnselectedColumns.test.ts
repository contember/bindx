// Regression test for $data exposing store columns outside the handle's selection (issue URL in the commit).
import { describe, expect, test } from 'bun:test'
import {
	EntityHandle,
	SchemaRegistry,
	type SchemaDefinition,
	type SelectionFieldMeta,
	type SelectionMeta,
} from '@contember/bindx'
import { createTestDispatcher } from '../shared/unitTestHelpers.js'

interface Author { id: string; name: string; email: string }

interface TestSchema {
	Author: Author
	[key: string]: object
}

const definition: SchemaDefinition<TestSchema> = {
	entities: {
		Author: { fields: { id: { type: 'scalar' }, name: { type: 'scalar' }, email: { type: 'scalar' } } },
	},
}

const schema = new SchemaRegistry(definition)

const scalar = (name: string): [string, SelectionFieldMeta] =>
	[name, { fieldName: name, alias: name, path: [name], isArray: false, isRelation: false }]

const nameOnly: SelectionMeta = { fields: new Map([scalar('id'), scalar('name')]) }

describe('EntityHandle.data with a selection', () => {
	test('should hold only the selected columns when another read fetched more of the same entity', () => {
		const { store, dispatcher } = createTestDispatcher()
		// Two queries on one store: one selects { id, name }, another { id, email }.
		store.writeServerRead('Author', { id: 'author-1', name: 'Jane' }, schema)
		store.writeServerRead('Author', { id: 'author-1', email: 'jane@example.com' }, schema)

		const author = EntityHandle.createRaw<Author>('author-1', 'Author', store, dispatcher, schema, undefined, nameOnly)

		expect(author.data).toEqual({ id: 'author-1', name: 'Jane' })
	})

	test('should let every key of data be read through fields under the same selection', () => {
		const { store, dispatcher } = createTestDispatcher()
		store.writeServerRead('Author', { id: 'author-1', name: 'Jane' }, schema)
		store.writeServerRead('Author', { id: 'author-1', email: 'jane@example.com' }, schema)

		const author = EntityHandle.createRaw<Author>('author-1', 'Author', store, dispatcher, schema, undefined, nameOnly)
		const fields: Record<string, unknown> = author.fields

		for (const key of Object.keys(author.data ?? {})) {
			expect(() => fields[key]).not.toThrow()
		}
	})
})

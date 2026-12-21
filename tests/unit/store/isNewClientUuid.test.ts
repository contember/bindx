// Regression test for <issue-url — filled in after Step 7>
import { describe, expect, test } from 'bun:test'
import { SnapshotStore } from '@contember/bindx'

describe('isNewEntity with a caller-provided id', () => {
	test('should report an entity created with a client-generated UUID as new until it is persisted', () => {
		const store = new SnapshotStore()
		const id = store.createEntity('Article', { id: '0b6f1f4e-3a5c-4d8e-9f21-7c4b2a1d9e05', title: 'Draft' })

		expect(store.existsOnServer('Article', id)).toBe(false)
		expect(store.isNewEntity('Article', id)).toBe(true)
		expect(store.getPersistedId('Article', id)).toBeNull()
	})
})

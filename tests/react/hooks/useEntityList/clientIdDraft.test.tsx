// Regression test for https://github.com/contember/bindx/issues/209: a draft added
// with a client-generated id is a draft like one with a temp id.
import '../../../setup'
import { afterEach, describe, expect, test } from 'bun:test'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import React from 'react'
import {
	BindxProvider,
	MockAdapter,
	defineSchema,
	entityDef,
	scalar,
	SnapshotStore,
	useEntityList,
} from '@contember/bindx-react'

afterEach(() => {
	cleanup()
})

interface Author {
	id: string
	name: string
}

const schema = defineSchema<{ Author: Author }>({
	entities: {
		Author: {
			fields: {
				id: scalar(),
				name: scalar(),
			},
		},
	},
})

const authorDef = entityDef<Author>('Author')
const CLIENT_ID = '0b6f1f4e-3a5c-4d8e-9f21-7c4b2a1d9e05'

interface ListControls {
	add: () => void
	remove: () => void
}

async function renderList(store: SnapshotStore): Promise<{ controls: ListControls; unmount: () => void }> {
	const adapter = new MockAdapter({ Author: { 'author-1': { id: 'author-1', name: 'Loaded' } } }, { delay: 0 })
	let controls: ListControls | undefined

	function AuthorList(): React.ReactElement | null {
		const authors = useEntityList(authorDef, {}, a => a.id().name())
		if (authors.$status !== 'ready') return null
		controls = {
			add: () => authors.$add({ id: CLIENT_ID, name: 'Draft' }),
			remove: () => authors.$remove(CLIENT_ID),
		}
		return null
	}

	const { unmount } = render(
		<BindxProvider adapter={adapter} store={store} schema={schema}>
			<AuthorList />
		</BindxProvider>,
	)
	await waitFor(() => expect(controls).toBeDefined())
	return { controls: controls!, unmount }
}

const pendingCreates = (store: SnapshotStore): string[] =>
	store.getAllDirtyEntities().filter(entity => entity.changeType === 'create').map(entity => entity.entityId)

describe('useEntityList draft with a client id', () => {
	test('removing it drops the draft instead of scheduling a delete', async () => {
		const store = new SnapshotStore()
		const { controls } = await renderList(store)

		act(() => controls.add())
		expect(pendingCreates(store)).toEqual([CLIENT_ID])

		act(() => controls.remove())
		expect(store.hasEntity('Author', CLIENT_ID)).toBe(false)
		expect(store.isScheduledForDeletion('Author', CLIENT_ID)).toBe(false)
		expect(store.getAllDirtyEntities()).toEqual([])
	})

	test('unmounting the list discards the unsaved draft', async () => {
		const store = new SnapshotStore()
		const { controls, unmount } = await renderList(store)

		act(() => controls.add())
		unmount()

		expect(pendingCreates(store)).toEqual([])
		expect(store.hasEntity('Author', 'author-1')).toBe(true)
	})
})

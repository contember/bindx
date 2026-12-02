/**
 * A new entity created through a has-one of another new entity, whose own has-many holds a
 * third new entity: Contember types the nested create without the field it is nested through
 * (`AuthorWithoutArticlesCreateInput`), so the third entity cannot ride inside it.
 */
import { describe, expect, test } from 'bun:test'
import { addToList, connectRelation, connectToList, type SchemaNames } from '@contember/bindx'
import { createEngineSession, isEngineAvailable, query } from './engine.js'

const schemaNames: SchemaNames = {
	entities: {
		Article: {
			name: 'Article',
			scalars: ['id', 'title'],
			fields: {
				id: { type: 'column' },
				title: { type: 'column' },
				author: { type: 'one', entity: 'Author', nullable: true, inverse: 'articles' },
				tags: { type: 'many', entity: 'Tag', relationKind: 'manyHasMany', inverse: 'articles' },
			},
		},
		Author: {
			name: 'Author',
			scalars: ['id', 'name'],
			fields: {
				id: { type: 'column' },
				name: { type: 'column' },
				articles: { type: 'many', entity: 'Article', relationKind: 'oneHasMany', inverse: 'author' },
			},
		},
		Tag: {
			name: 'Tag',
			scalars: ['id', 'name'],
			fields: {
				id: { type: 'column' },
				name: { type: 'column' },
				articles: { type: 'many', entity: 'Article', relationKind: 'manyHasMany', inverse: 'tags' },
			},
		},
	},
	enums: {},
}

interface AuthorRow {
	readonly name: string
	readonly articles: readonly { readonly title: string }[]
}

describe.skipIf(!isEngineAvailable)('a new has-one target with a new has-many item of its own', () => {
	test('should persist the leaf, its new author and the author\'s other new article', async () => {
		const { store, dispatcher, persister, mutations } = createEngineSession(schemaNames)
		const marker = crypto.randomUUID()
		const author = store.createEntity('Author', { name: `Mid ${marker}` })
		const kid = store.createEntity('Article', { title: `Kid ${marker}` })
		dispatcher.dispatch(addToList('Author', author, 'articles', 'Article', kid))
		const leaf = store.createEntity('Article', { title: `Leaf ${marker}` })
		dispatcher.dispatch(connectRelation('Article', leaf, 'author', author, 'Author'))

		const result = await persister.persistAll()

		expect(result.results.filter(item => !item.success).map(item => item.error?.message)).toEqual([])
		expect(result.success).toBe(true)
		const { listAuthor } = await query<{ listAuthor: AuthorRow[] }>(
			`{ listAuthor(filter: { name: { eq: "Mid ${marker}" } }) { name articles(orderBy: [{ title: asc }]) { title } } }`,
		)
		expect(listAuthor).toEqual([
			{ name: `Mid ${marker}`, articles: [{ title: `Kid ${marker}` }, { title: `Leaf ${marker}` }] },
		])
		// The author's list cannot ride in the leaf's create, so it follows once the author has a server id.
		expect(mutations).toHaveLength(2)
		const again = await persister.persistAll()
		expect(again.results).toEqual([])
		expect(store.getPersistedId('Article', kid)).not.toBeNull()
	})

	test('should create a new list item whose back reference names the list owner in one mutation', async () => {
		const { store, dispatcher, persister, mutations } = createEngineSession(schemaNames)
		const marker = crypto.randomUUID()
		const { createAuthor } = await query<{ createAuthor: { node: { id: string } } }>(
			`mutation { createAuthor(data: { name: "Owner ${marker}" }) { node { id } } }`,
		)
		const authorId = createAuthor.node.id
		store.setEntityData('Author', authorId, { id: authorId, name: `Owner ${marker}` }, true)
		store.getOrCreateHasMany('Author', authorId, 'articles', [])
		const article = store.createEntity('Article', { title: `Item ${marker}` })
		dispatcher.dispatch(addToList('Author', authorId, 'articles', 'Article', article))
		dispatcher.dispatch(connectRelation('Article', article, 'author', authorId, 'Author'))

		const result = await persister.persistAll()

		expect(result.results.filter(item => !item.success).map(item => item.error?.message)).toEqual([])
		const { listArticle } = await query<{ listArticle: { title: string; author: { name: string } | null }[] }>(
			`{ listArticle(filter: { title: { eq: "Item ${marker}" } }) { title author { name } } }`,
		)
		expect(listArticle).toEqual([{ title: `Item ${marker}`, author: { name: `Owner ${marker}` } }])
		expect(mutations).toHaveLength(1)
		expect((await persister.persistAll()).results).toEqual([])
	})
	test('should create a new tag listing the article whose tags it joins in one mutation', async () => {
		const { store, dispatcher, persister, mutations } = createEngineSession(schemaNames)
		const marker = crypto.randomUUID()
		const { createArticle } = await query<{ createArticle: { node: { id: string } } }>(
			`mutation { createArticle(data: { title: "Tagged ${marker}" }) { node { id } } }`,
		)
		const articleId = createArticle.node.id
		store.setEntityData('Article', articleId, { id: articleId, title: `Tagged ${marker}` }, true)
		store.getOrCreateHasMany('Article', articleId, 'tags', [])
		const tag = store.createEntity('Tag', { name: `Tag ${marker}` })
		store.getOrCreateHasMany('Tag', tag, 'articles', [])
		dispatcher.dispatch(addToList('Article', articleId, 'tags', 'Tag', tag))
		dispatcher.dispatch(connectToList('Tag', tag, 'articles', articleId, 'Article'))

		const result = await persister.persistAll()

		expect(result.results.filter(item => !item.success).map(item => item.error?.message)).toEqual([])
		const { listTag } = await query<{ listTag: { name: string; articles: { title: string }[] }[] }>(
			`{ listTag(filter: { name: { eq: "Tag ${marker}" } }) { name articles { title } } }`,
		)
		expect(listTag).toEqual([{ name: `Tag ${marker}`, articles: [{ title: `Tagged ${marker}` }] }])
		expect(mutations).toHaveLength(1)
		expect((await persister.persistAll()).results).toEqual([])
	})
	for (const authorFirst of [true, false]) {
		test(`should persist a new author with a new article whose author points back at it, ${authorFirst ? 'author' : 'article'} created first`, async () => {
			const { store, dispatcher, persister, mutations } = createEngineSession(schemaNames)
			const marker = crypto.randomUUID()
			const createAuthor = (): string => store.createEntity('Author', { name: `Owner ${marker}` })
			const createArticle = (): string => store.createEntity('Article', { title: `Item ${marker}` })
			const first = authorFirst ? createAuthor() : createArticle()
			const second = authorFirst ? createArticle() : createAuthor()
			const [author, article] = authorFirst ? [first, second] : [second, first]
			dispatcher.dispatch(addToList('Author', author, 'articles', 'Article', article))
			dispatcher.dispatch(connectRelation('Article', article, 'author', author, 'Author'))

			const result = await persister.persistAll()

			expect(result.results.filter(item => !item.success).map(item => item.error?.message)).toEqual([])
			const { listAuthor } = await query<{ listAuthor: AuthorRow[] }>(
				`{ listAuthor(filter: { name: { eq: "Owner ${marker}" } }) { name articles { title } } }`,
			)
			expect(listAuthor).toEqual([{ name: `Owner ${marker}`, articles: [{ title: `Item ${marker}` }] }])
			expect(mutations).toHaveLength(1)
			expect((await persister.persistAll()).results).toEqual([])
		})
	}
})

import '../../setup'
import { afterEach, describe, expect, test } from 'bun:test'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import React from 'react'
import { BindxProvider, Entity, MockAdapter, defineSchema, entityDef, hasMany, scalar } from '@contember/bindx-react'
import {
	BlockEditor,
	Editable,
	paragraphElementType,
	tableCellElementType,
	tableElementType,
	tableRowElementType,
	withParagraphs,
	withTables,
} from '@contember/bindx-editor'
import type { BlockDefinitions } from '@contember/bindx-editor'
import { type Descendant, type Editor, Element as SlateElement, Node as SlateNode, type Range, Transforms } from 'slate'
import type { RenderElementProps } from 'slate-react'

// Edits over a table in a rendered BlockEditor: inserting blocks (insertBlock), starting an IME composition,
// deleting at the edges of a cell, and Enter in a block with a reference.

afterEach(() => {
	cleanup()
})

interface ContentReference {
	id: string
	type: string
}

type JSONPrimitive = string | number | boolean | null
type JSONValue = JSONPrimitive | { readonly [K in string]?: JSONValue } | readonly JSONValue[]

interface Article {
	id: string
	richContent: JSONValue | null
	contentReferences: ContentReference[]
}

const schema = defineSchema<{ Article: Article, ContentReference: ContentReference }>({
	entities: {
		Article: { fields: { id: scalar(), richContent: scalar(), contentReferences: hasMany('ContentReference') } },
		ContentReference: { fields: { id: scalar(), type: scalar() } },
	},
})

const ArticleDef = entityDef<Article>('Article')

const paragraph = (text: string) => ({ type: paragraphElementType, children: [{ text }] })
const row = (...texts: string[]) => ({
	type: tableRowElementType,
	children: texts.map(text => ({ type: tableCellElementType, children: [{ text }] })),
})

const plugins = [
	withParagraphs({ render: (props: RenderElementProps) => <p {...props.attributes}>{props.children}</p> }),
	withTables({
		renderTable: props => <table {...props.attributes}><tbody>{props.children}</tbody></table>,
		renderTableRow: props => <tr {...props.attributes}>{props.children}</tr>,
		renderTableCell: props => <td {...props.attributes}>{props.children}</td>,
	}),
]

// Both blocks are reference-less (no staticRender); only the note is editable.
const blocks: BlockDefinitions<ContentReference> = {
	note: {
		isVoid: false,
		render: props => <div {...props.attributes}>{props.children}</div>,
	},
	divider: {
		isVoid: true,
		render: props => <div {...props.attributes} contentEditable={false}><hr />{props.children}</div>,
	},
}

// One line per top-level block, one per table row; cell blocks are joined by " ¶ ".
const describeNode = (node: Descendant): string => {
	if (!SlateElement.isElement(node)) {
		return node.text
	}
	if (node.type === tableElementType) {
		return node.children
			.map(tableRow => SlateElement.isElement(tableRow) ? tableRow.children.map(describeCell).join(' | ') : '')
			.join('\n')
	}
	if (node.type === 'note' || node.type === 'divider') {
		return `[${node.type}]`
	}
	return SlateNode.string(node)
}
const describeCell = (cell: Descendant): string =>
	SlateElement.isElement(cell) && cell.children.some(child => SlateElement.isElement(child))
		? cell.children.map(describeNode).join(' ¶ ')
		: SlateNode.string(cell)
const describeDocument = (editor: Editor): string[] => editor.children.map(describeNode)

const initialChildren = [
	paragraph('before'),
	{ type: tableElementType, children: [row('a0', 'b0', 'c0'), row('a1', 'b1', 'c1')] },
	paragraph('after text'),
]

const noteReferenceId = 'note-1'

const renderEditor = async (children: JSONValue[] = initialChildren): Promise<{ editor: Editor, editable: HTMLElement }> => {
	const richContent = { formatVersion: 2, children }
	const adapter = new MockAdapter({
		Article: { 'article-1': { id: 'article-1', richContent, contentReferences: [{ id: noteReferenceId, type: 'note' }] } },
		ContentReference: { [noteReferenceId]: { id: noteReferenceId, type: 'note' } },
	}, { delay: 0 })
	let captured: Editor | null = null
	const result = render(
		<BindxProvider adapter={adapter} schema={schema}>
			<Entity entity={ArticleDef} by={{ id: 'article-1' }} loading={<div>Loading</div>}>
				{article => (
					<BlockEditor field={article.richContent} references={article.contentReferences} discriminationField="type" blocks={blocks} plugins={plugins}>
						{editor => {
							captured = editor
							return <Editable data-testid="editable" renderElement={editor.renderElement} renderLeaf={editor.renderLeaf} onCompositionStart={editor.onCompositionStart} />
						}}
					</BlockEditor>
				)}
			</Entity>
		</BindxProvider>,
	)
	const editable = await waitFor(() => result.getByTestId('editable'))
	if (!captured) {
		throw new Error('The editor was not rendered')
	}
	return { editor: captured, editable }
}

const initialTable = 'a0 | b0 | c0\na1 | b1 | c1'
const initialDocument = ['before', initialTable, 'after text']

describe('inserting a block in a block editor with a table', () => {
	const insertBlock = async (name: string, selection: Range): Promise<string[]> => {
		const { editor } = await renderEditor()
		act(() => {
			Transforms.select(editor, selection)
			editor.insertBlock?.(name)
		})
		return describeDocument(editor)
	}
	const caret = (path: number[], offset: number): Range => ({ anchor: { path, offset }, focus: { path, offset } })

	test('should put a non-void block without a reference between the halves of the paragraph', async () => {
		expect(await insertBlock('note', caret([2, 0], 5))).toEqual(['before', initialTable, 'after', '[note]', ' text'])
	})

	test('should put a non-void block inside a cell between the halves of the cell text', async () => {
		expect(await insertBlock('note', caret([1, 0, 1, 0], 1))).toEqual(['before', 'a0 | b ¶ [note] ¶ 0 | c0\na1 | b1 | c1', 'after text'])
	})

	test('should keep the cell text when a void block is inserted at the start of a cell', async () => {
		expect(await insertBlock('divider', caret([1, 0, 1, 0], 0))).toEqual(['before', 'a0 | [divider] ¶ b0 | c0\na1 | b1 | c1', 'after text'])
	})

	test('should put a block at the end of a selection across cells and keep every cell', async () => {
		const acrossCells = { anchor: { path: [1, 0, 0, 0], offset: 1 }, focus: { path: [1, 0, 1, 0], offset: 1 } }

		expect(await insertBlock('note', acrossCells)).toEqual(['before', 'a0 | b ¶ [note] ¶ 0 | c0\na1 | b1 | c1', 'after text'])
	})
})

describe('starting an IME composition over a selection across table cells', () => {
	test('should collapse the selection to its focus in the editor and on the page, and keep the table', async () => {
		const { editor, editable } = await renderEditor()
		act(() => {
			Transforms.select(editor, { anchor: { path: [1, 0, 0, 0], offset: 1 }, focus: { path: [1, 0, 1, 0], offset: 1 } })
		})

		// The browser composes over its own selection, so both must hold the caret before the composed text arrives.
		fireEvent.compositionStart(editable, { data: '' })

		const focus = { path: [1, 0, 1, 0], offset: 1 }
		expect(editor.selection).toEqual({ anchor: focus, focus })
		const domSelection = window.getSelection()
		expect(domSelection?.isCollapsed).toBe(true)
		expect(domSelection?.anchorNode?.textContent).toBe('b0')
		expect(domSelection?.anchorOffset).toBe(1)
		expect(describeDocument(editor)).toEqual(initialDocument)
	})
})

describe('deleting at the edge of a table cell that holds several paragraphs', () => {
	// The middle cell holds two paragraphs, so the closest block of a caret in it is a paragraph, not the cell.
	const renderCellWithParagraphs = (): Promise<{ editor: Editor, editable: HTMLElement }> => renderEditor([
		paragraph('before'),
		{
			type: tableElementType,
			children: [
				{
					type: tableRowElementType,
					children: [
						{ type: tableCellElementType, children: [{ text: 'a0' }] },
						{ type: tableCellElementType, children: [paragraph('b0'), paragraph('b0 second')] },
						{ type: tableCellElementType, children: [{ text: 'c0' }] },
					],
				},
			],
		},
		paragraph('after text'),
	])
	const cellWithParagraphs = 'a0 | b0 ¶ b0 second | c0'

	test('should keep the cells when Backspace is pressed at the start of the first paragraph of a cell', async () => {
		const { editor } = await renderCellWithParagraphs()
		act(() => {
			Transforms.select(editor, { path: [1, 0, 1, 0, 0], offset: 0 })
			editor.deleteBackward('character')
		})

		expect(describeDocument(editor)).toEqual(['before', cellWithParagraphs, 'after text'])
	})

	test('should keep the cells when Delete is pressed at the end of the last paragraph of a cell', async () => {
		const { editor } = await renderCellWithParagraphs()
		act(() => {
			Transforms.select(editor, { path: [1, 0, 1, 1, 0], offset: 'b0 second'.length })
			editor.deleteForward('character')
		})

		expect(describeDocument(editor)).toEqual(['before', cellWithParagraphs, 'after text'])
	})

	test('should merge the paragraphs of the cell when Backspace is pressed at the start of the second one', async () => {
		const { editor } = await renderCellWithParagraphs()
		act(() => {
			Transforms.select(editor, { path: [1, 0, 1, 1, 0], offset: 0 })
			editor.deleteBackward('character')
		})

		expect(describeDocument(editor)).toEqual(['before', 'a0 | b0b0 second | c0', 'after text'])
	})
})

describe('pressing Enter in a block with a reference that holds bare text', () => {
	test('should delete the selected text before splitting the block', async () => {
		const { editor } = await renderEditor([
			paragraph('before'),
			{ type: 'note', referenceId: noteReferenceId, children: [{ text: 'note text' }] },
			paragraph('after text'),
		])
		act(() => {
			Transforms.select(editor, { anchor: { path: [1, 0], offset: 4 }, focus: { path: [1, 0], offset: 'note te'.length } })
			editor.insertBreak()
		})

		const note = editor.children[1]
		expect(SlateElement.isElement(note) ? note.children.map(child => SlateNode.string(child)) : []).toEqual(['note', 'xt'])
		expect(editor.selection).toEqual({ anchor: { path: [1, 1, 0], offset: 0 }, focus: { path: [1, 1, 0], offset: 0 } })
	})
})

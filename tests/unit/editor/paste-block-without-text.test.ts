// Regression test for https://github.com/contember/bindx/issues/210
import { describe, expect, test } from 'bun:test'
import { type Descendant, Editor, Node as SlateNode, Transforms } from 'slate'
import {
	createEditorWithEssentials,
	headingElementType,
	listItemElementType,
	paragraphElementType,
	tableCellElementType,
	unorderedListElementType,
	withHeadings,
	withLists,
	withParagraphs,
	withTables,
} from '@contember/bindx-editor'
import type { ReactNode } from 'react'

const noopRender = (props: { children: ReactNode }): ReactNode => props.children

const buildEditor = (): Editor => {
	const editor = createEditorWithEssentials({ defaultElementType: paragraphElementType })
	withParagraphs({ render: noopRender as never })(editor)
	withHeadings({ render: noopRender as never })(editor)
	withLists({ renderListItem: noopRender as never, renderOrderedList: noopRender as never, renderUnorderedList: noopRender as never })(editor)
	withTables({ renderTable: noopRender as never, renderTableRow: noopRender as never, renderTableCell: noopRender as never })(editor)
	return editor
}

const deserialize = (html: string): Descendant[] => {
	const doc = new DOMParser().parseFromString(html, 'text/html')
	return buildEditor().htmlDeserializer.deserializeBlocks(Array.from(doc.body.childNodes), {})
}

const pasteHtml = (html: string, into: string = 'A'): Editor => {
	const editor = buildEditor()
	editor.children = [{ type: paragraphElementType, children: [{ text: into }] }]
	Transforms.select(editor, { path: [0, 0], offset: into.length })
	editor.insertData({ getData: (type: string) => (type === 'text/html' ? html : '') } as DataTransfer)
	return editor
}

const emptyText = [{ text: '' }]

describe('paste of a block without text', () => {
	test('a <p> holding only a picture becomes a paragraph with an empty text leaf', () => {
		expect(deserialize('<p>X</p><p><img src="a.png"></p>')).toEqual([
			{ type: paragraphElementType, children: [{ text: 'X' }] },
			{ type: paragraphElementType, children: emptyText },
		])
	})

	test('an empty <p> becomes a paragraph with an empty text leaf', () => {
		expect(deserialize('<p></p>')).toEqual([{ type: paragraphElementType, children: emptyText }])
	})

	test('pasting a paragraph without text keeps the rest of the paste', () => {
		const editor = pasteHtml('<p>X</p><p><img src="a.png"></p>')

		expect(editor.children.map(node => SlateNode.string(node))).toEqual(['AX', ''])
	})

	test('an empty heading, list item and table cell get an empty text leaf', () => {
		const [heading] = deserialize('<h2></h2>')
		const [list] = deserialize('<ul><li></li></ul>')
		const cells = deserialize('<table><tr><td></td></tr></table>')

		expect(heading).toMatchObject({ type: headingElementType, children: emptyText })
		expect(list).toEqual({ type: unorderedListElementType, children: [{ type: listItemElementType, children: emptyText }] })
		expect(cells).toMatchObject([{ children: [{ children: [{ type: tableCellElementType, children: emptyText }] }] }])
	})

	test('an empty Word list item gets an empty text leaf', () => {
		const [list] = deserialize('<p class="MsoListParagraph" style="mso-list:l0 level1 lfo1"><img src="a.png"></p>')

		expect(list).toEqual({ type: unorderedListElementType, children: [{ type: listItemElementType, children: emptyText }] })
	})

	test('pasting empty blocks does not throw', () => {
		for (const html of ['<p></p>', '<h2></h2>', '<ul><li></li></ul>', '<table><tr><td></td></tr></table>']) {
			expect(() => pasteHtml(html)).not.toThrow()
		}
	})

	test('pasting a list item that holds only an empty list or table does not throw', () => {
		for (const html of ['<ul><li><ul></ul></li></ul>', '<ul><li><table></table></li></ul>']) {
			expect(() => pasteHtml(html, '')).not.toThrow()
		}
	})
})

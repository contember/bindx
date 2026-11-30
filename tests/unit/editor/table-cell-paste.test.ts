// Regression test for <issue-url — filled in after the issue is created>
import { describe, expect, test } from 'bun:test'
import { Editor, Node as SlateNode, Transforms } from 'slate'
import {
	createEditorWithEssentials,
	paragraphElementType,
	tableCellElementType,
	tableElementType,
	tableRowElementType,
	withParagraphs,
	withTables,
} from '@contember/bindx-editor'
import type { ReactNode } from 'react'

// Renderers are irrelevant for editor-level transform tests; provide trivial stubs.
const noopRender = (props: { children: ReactNode }): ReactNode => props.children as ReactNode

const buildEditor = (): Editor => {
	const editor = createEditorWithEssentials({ defaultElementType: paragraphElementType })
	const plugins = [
		withParagraphs({ render: noopRender as never }),
		withTables({ renderTable: noopRender as never, renderTableRow: noopRender as never, renderTableCell: noopRender as never }),
	]
	for (const plugin of plugins) {
		;(plugin as (e: Editor) => Editor)(editor)
	}
	return editor
}

const cell = (text: string) => ({ type: tableCellElementType, children: [{ text }] })
const row = (...texts: string[]) => ({ type: tableRowElementType, children: texts.map(cell) })

// The text of every cell, row by row.
const cellTexts = (editor: Editor): string[][] =>
	(editor.children[0] as { children: { children: unknown[] }[] }).children.map(tableRow =>
		tableRow.children.map(tableCell => SlateNode.string(tableCell as SlateNode)))

describe('pasting into a table cell', () => {
	test('should keep every cell of the row when two paragraphs are pasted into a cell', () => {
		const editor = buildEditor()
		editor.children = [{ type: tableElementType, children: [row('r0c0', 'r0c1'), row('r1c0', 'r1c1')] } as never]
		Editor.normalize(editor, { force: true })
		// The caret at the end of the first cell, which bindx stores as bare inlines (no paragraph).
		Transforms.select(editor, Editor.end(editor, [0, 0, 0]))

		// What a paste of two paragraphs from Word or a web page ends up calling.
		editor.insertFragment([
			{ type: paragraphElementType, children: [{ text: 'X' }] },
			{ type: paragraphElementType, children: [{ text: 'Y' }] },
		] as never)

		// Expected: the pasted paragraphs land in the first cell, and the second cell keeps its text.
		expect(cellTexts(editor)).toEqual([['r0c0XY', 'r0c1'], ['r1c0', 'r1c1']])
	})
})

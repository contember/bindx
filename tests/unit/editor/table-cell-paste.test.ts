// Regression test for https://github.com/contember/bindx/issues/193
import { describe, expect, test } from 'bun:test'
import { Editor, Node as SlateNode, type Range, Transforms } from 'slate'
import {
	createEditorWithEssentials,
	paragraphElementType,
	tableCellElementType,
	tableElementType,
	tableRowElementType,
	withParagraphs,
	withNewline,
	withTables,
	type TableCellElement,
	type TableElement,
	type TableRowElement,
} from '@contember/bindx-editor'
import type { ReactNode } from 'react'
import { referenceOverrides } from '../../../packages/bindx-editor/src/plugins/references/referenceOverrides.js'

// Renderers are irrelevant for editor-level transform tests; provide trivial stubs.
const noopRender = (props: { children: ReactNode }): ReactNode => props.children as ReactNode

const buildEditor = (): Editor => {
	const editor = createEditorWithEssentials({ defaultElementType: paragraphElementType })
	const plugins = [
		withParagraphs({ render: noopRender as never }),
		withTables({ renderTable: noopRender as never, renderTableRow: noopRender as never, renderTableCell: noopRender as never }),
		withNewline(),
	]
	for (const plugin of plugins) {
		;(plugin as (e: Editor) => Editor)(editor)
	}
	return editor
}

const cell = (text: string): TableCellElement => ({ type: tableCellElementType, children: [{ text }] })
const row = (...texts: string[]): TableRowElement => ({ type: tableRowElementType, children: texts.map(cell) })
const table = (...rows: TableRowElement[]): TableElement => ({ type: tableElementType, children: rows })
const paragraph = (text: string) => ({ type: paragraphElementType, children: [{ text }] })

const editorWithTable = (tableElement: TableElement): Editor => {
	const editor = buildEditor()
	editor.children = [tableElement]
	Editor.normalize(editor, { force: true })
	return editor
}

// The text of each block of the cell at the given path.
const cellBlockTexts = (editor: Editor, cellPath: number[]): string[] =>
	Array.from(SlateNode.children(editor, cellPath), ([child]) => SlateNode.string(child))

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
		expect(cellBlockTexts(editor, [0, 0, 0])).toEqual(['r0c0X', 'Y'])
	})

	test('should split the cell text around blocks pasted in the middle of it', () => {
		const editor = editorWithTable(table(row('r0c0', 'r0c1'), row('r1c0', 'r1c1')))
		Transforms.select(editor, { path: [0, 0, 0, 0], offset: 2 })

		editor.insertFragment([paragraph('X'), paragraph('M'), paragraph('Y')])

		expect(cellBlockTexts(editor, [0, 0, 0])).toEqual(['r0X', 'M', 'Yc0'])
		expect(cellTexts(editor)).toEqual([['r0XMYc0', 'r0c1'], ['r1c0', 'r1c1']])
	})

	test('should split the paragraph, not the cell, when the cell holds paragraphs', () => {
		const multiParagraphCell: TableCellElement = { type: tableCellElementType, children: [paragraph('a'), paragraph('b')] }
		const editor = editorWithTable(table({ type: tableRowElementType, children: [multiParagraphCell, cell('r0c1')] }, row('r1c0', 'r1c1')))
		Transforms.select(editor, Editor.end(editor, [0, 0, 0, 0]))

		editor.insertFragment([paragraph('X'), paragraph('Y')])

		expect(cellBlockTexts(editor, [0, 0, 0])).toEqual(['aX', 'Y', 'b'])
		expect(cellTexts(editor)).toEqual([['aXYb', 'r0c1'], ['r1c0', 'r1c1']])
	})

	test('should keep the cell when several lines of plain text are pasted into it', () => {
		const editor = editorWithTable(table(row('r0c0', 'r0c1'), row('r1c0', 'r1c1')))
		Transforms.select(editor, Editor.end(editor, [0, 0, 0]))
		const data = new DataTransfer()
		data.setData('text/plain', 'X\nY')

		editor.insertTextData(data)

		expect(cellBlockTexts(editor, [0, 0, 0])).toEqual(['r0c0X', 'Y'])
		expect(cellTexts(editor)).toEqual([['r0c0XY', 'r0c1'], ['r1c0', 'r1c1']])
	})

	test('should paste a table into a cell as one block per pasted cell', () => {
		const editor = editorWithTable(table(row('r0c0', 'r0c1'), row('r1c0', 'r1c1')))
		Transforms.select(editor, Editor.end(editor, [0, 0, 0]))

		editor.insertFragment([table(row('A', 'B'), row('C', 'D'))])

		expect(cellBlockTexts(editor, [0, 0, 0])).toEqual(['r0c0A', 'B', 'C', 'D'])
		expect(cellTexts(editor)).toEqual([['r0c0ABCD', 'r0c1'], ['r1c0', 'r1c1']])
	})

	test('should paste text copied from a cell into another cell as text', () => {
		const editor = editorWithTable(table(row('r0c0', 'r0c1'), row('r1c0', 'r1c1')))
		Transforms.select(editor, Editor.end(editor, [0, 0, 0]))

		// Slate copies the ancestors of a selection inside a cell along with its text.
		editor.insertFragment([table(row('X'))])

		expect(editor.children[0]).toEqual(table(row('r0c0X', 'r0c1'), row('r1c0', 'r1c1')))
	})
})

describe('normalizing a table cell', () => {
	test('should keep the text of a cell left with a single paragraph', () => {
		const multiParagraphCell: TableCellElement = { type: tableCellElementType, children: [paragraph('a'), paragraph('b')] }
		const editor = editorWithTable(table({ type: tableRowElementType, children: [multiParagraphCell, cell('r0c1')] }))

		Transforms.removeNodes(editor, { at: [0, 0, 0, 1] })

		expect(editor.children[0]).toEqual(table(row('a', 'r0c1')))
	})
})

describe('evening out a ragged table row', () => {
	test('should merge the excess cells of a row into its last cell', () => {
		const editor = editorWithTable(table(row('a', 'b'), row('c', 'd', 'e', 'f'), row('g', 'h')))

		expect(cellTexts(editor)).toEqual([['a', 'b'], ['c', 'def'], ['g', 'h']])
		expect(cellBlockTexts(editor, [0, 1, 1])).toEqual(['d', 'e', 'f'])
	})

	test('should merge the excess cells of the first row into its first cell', () => {
		const editor = editorWithTable(table(row('x', 'a', 'b'), row('c', 'd'), row('g', 'h')))

		expect(cellTexts(editor)).toEqual([['xa', 'b'], ['c', 'd'], ['g', 'h']])
		expect(cellBlockTexts(editor, [0, 0, 0])).toEqual(['x', 'a'])
	})

	test('should drop an empty excess cell without adding a block', () => {
		const editor = editorWithTable(table(row('a', 'b'), row('c', 'd', ''), row('g', 'h')))

		expect(editor.children[0]).toEqual(table(row('a', 'b'), row('c', 'd'), row('g', 'h')))
	})
})

describe('editing over a selection that crosses table cells', () => {
	const edits: [string, (editor: Editor) => void][] = [
		['a character is typed', editor => Editor.insertText(editor, 'X')],
		['a character is typed with a mark set', editor => {
			editor.marks = { isBold: true }
			Editor.insertText(editor, 'X')
		}],
		['the selection is deleted', editor => Editor.deleteFragment(editor)],
		['the selection is deleted backwards', editor => Editor.deleteFragment(editor, { direction: 'backward' })],
		// What slate-react's drop handler does with the range dragged from inside the editor.
		['the dragged selection is deleted on drop', editor => {
			const { selection } = editor
			if (selection) {
				Transforms.delete(editor, { at: selection })
			}
		}],
		['Enter is pressed', editor => Editor.insertBreak(editor)],
		['a soft break is inserted', editor => Editor.insertSoftBreak(editor)],
		['a soft line break is inserted', editor => editor.onKeyDown({ key: 'Enter', shiftKey: true, preventDefault: () => {} } as never)],
		['a fragment is pasted', editor => editor.insertFragment([paragraph('X'), paragraph('Y')])],
		['plain text is pasted', editor => {
			const data = new DataTransfer()
			data.setData('text/plain', 'X\nY')
			editor.insertData(data)
		}],
		['HTML is pasted', editor => {
			const data = new DataTransfer()
			data.setData('text/html', '<p>X</p><p>Y</p>')
			data.setData('text/plain', 'X\nY')
			editor.insertData(data)
		}],
	]
	const selections: [string, Range][] = [
		['two cells of a row', { anchor: { path: [1, 0, 0, 0], offset: 1 }, focus: { path: [1, 0, 1, 0], offset: 1 } }],
		['two cells of a row selected backwards', { anchor: { path: [1, 0, 1, 0], offset: 1 }, focus: { path: [1, 0, 0, 0], offset: 1 } }],
		['cells of two rows', { anchor: { path: [1, 0, 1, 0], offset: 1 }, focus: { path: [1, 1, 0, 0], offset: 1 } }],
		['the paragraph before the table and a cell', { anchor: { path: [0, 0], offset: 1 }, focus: { path: [1, 0, 1, 0], offset: 1 } }],
		['a cell and the paragraph after the table', { anchor: { path: [1, 1, 1, 0], offset: 1 }, focus: { path: [2, 0], offset: 1 } }],
	]
	for (const [editName, edit] of edits) {
		for (const [selectionName, selection] of selections) {
			test(`should leave the table as it is when ${editName} over ${selectionName}`, () => {
				const editor = buildEditor()
				editor.children = [paragraph('before'), table(row('a0', 'b0', 'c0'), row('a1', 'b1', 'c1')), paragraph('after')]
				Editor.normalize(editor, { force: true })
				Transforms.select(editor, selection)

				edit(editor)

				expect(editor.children).toEqual([paragraph('before'), table(row('a0', 'b0', 'c0'), row('a1', 'b1', 'c1')), paragraph('after')])
			})
		}
	}

	test('should replace only the cell when plain text is pasted over a triple-clicked cell', () => {
		const editor = editorWithTable(table(row('a0', 'b0'), row('a1', 'b1')))
		// A triple-click selects the cell up to the start of the next one.
		Transforms.select(editor, { anchor: { path: [0, 0, 0, 0], offset: 0 }, focus: { path: [0, 0, 1, 0], offset: 0 } })
		const data = new DataTransfer()
		data.setData('text/plain', 'X\nY')

		editor.insertData(data)

		expect(cellBlockTexts(editor, [0, 0, 0])).toEqual(['X', 'Y'])
		expect(cellTexts(editor)).toEqual([['XY', 'b0'], ['a1', 'b1']])
	})

	test('should leave the table as it is when text is inserted at a range across cells', () => {
		const editor = editorWithTable(table(row('a0', 'b0'), row('a1', 'b1')))
		// Slate inserts text only while the editor has a selection, wherever it is.
		Transforms.select(editor, Editor.start(editor, [0, 0, 0]))

		editor.insertText('X', { at: { anchor: { path: [0, 0, 0, 0], offset: 1 }, focus: { path: [0, 1, 1, 0], offset: 1 } } })

		expect(editor.children[0]).toEqual(table(row('a0', 'b0'), row('a1', 'b1')))
	})

	test('should insert a block at the end of a selection across cells without deleting it', () => {
		const insertBlock = (selection: Range): Editor => {
			const editor = buildEditor()
			editor.registerElement({ type: 'callout', canContainAnyBlocks: true, render: noopRender as never })
			referenceOverrides(editor)
			editor.children = [paragraph('before'), table(row('a0', 'b0'), row('a1', 'b1')), paragraph('after')]
			Editor.normalize(editor, { force: true })
			Transforms.select(editor, selection)
			editor.insertNode({ type: 'callout', referenceId: 'callout-reference', children: [{ text: '' }] })
			return editor
		}
		const end = { path: [1, 1, 0, 0], offset: 1 }

		const acrossCells = insertBlock({ anchor: { path: [0, 0], offset: 1 }, focus: end })

		expect(acrossCells.children).toEqual(insertBlock({ anchor: end, focus: end }).children)
	})

	test('should replace only the cell when a character is typed over a triple-clicked cell', () => {
		const editor = editorWithTable(table(row('a0', 'b0'), row('a1', 'b1')))
		Transforms.select(editor, { anchor: { path: [0, 0, 0, 0], offset: 0 }, focus: { path: [0, 0, 1, 0], offset: 0 } })

		Editor.insertText(editor, 'X')

		expect(editor.children[0]).toEqual(table(row('X', 'b0'), row('a1', 'b1')))
	})

	test('should leave the table as it is when a range from a cell to the end of the document is deleted on drop', () => {
		// The table is the last block and its last cell is empty, so a triple-click on the cell before it hangs
		// to the end of the document, which slate deletes without trimming.
		const editor = editorWithTable(table(row('a0', '')))
		const range = { anchor: { path: [0, 0, 0, 0], offset: 0 }, focus: Editor.end(editor, []) }

		Transforms.delete(editor, { at: range })

		expect(editor.children).toEqual([table(row('a0', ''))])
	})

	test('should delete the selected text when Enter is pressed over a selection inside one cell', () => {
		const editor = editorWithTable(table(row('abc', 'b0'), row('a1', 'b1')))
		Transforms.select(editor, { anchor: { path: [0, 0, 0, 0], offset: 1 }, focus: { path: [0, 0, 0, 0], offset: 2 } })

		Editor.insertBreak(editor)

		expect(cellBlockTexts(editor, [0, 0, 0])).toEqual(['a', 'c'])
		expect(cellTexts(editor)).toEqual([['ac', 'b0'], ['a1', 'b1']])
	})

	test('should empty only the cell when a triple-clicked cell is deleted', () => {
		const editor = editorWithTable(table(row('a0', 'b0'), row('a1', 'b1')))
		Transforms.select(editor, { anchor: { path: [0, 0, 0, 0], offset: 0 }, focus: { path: [0, 0, 1, 0], offset: 0 } })

		Editor.deleteFragment(editor)

		expect(editor.children[0]).toEqual(table(row('', 'b0'), row('a1', 'b1')))
	})

	test('should replace only the cell when a fragment is pasted over a triple-clicked cell', () => {
		const editor = editorWithTable(table(row('a0', 'b0'), row('a1', 'b1')))
		Transforms.select(editor, { anchor: { path: [0, 0, 0, 0], offset: 0 }, focus: { path: [0, 0, 1, 0], offset: 0 } })

		editor.insertFragment([paragraph('X'), paragraph('Y')])

		expect(cellBlockTexts(editor, [0, 0, 0])).toEqual(['X', 'Y'])
		expect(cellTexts(editor)).toEqual([['XY', 'b0'], ['a1', 'b1']])
	})
})

describe('pasting plain text over a selection that crosses table cells into an element with a reference', () => {
	test('should leave the table as it is', () => {
		const editor = buildEditor()
		editor.registerElement({ type: 'callout', canContainAnyBlocks: true, render: noopRender as never })
		referenceOverrides(editor)
		const callout = { type: 'callout', referenceId: 'callout-reference', children: [{ text: 'after' }] }
		editor.children = [table(row('a0', 'b0'), row('a1', 'b1')), callout]
		Editor.normalize(editor, { force: true })
		// The focus in the element with a reference sends a paste through the reference paste handling.
		Transforms.select(editor, { anchor: { path: [0, 1, 0, 0], offset: 1 }, focus: { path: [1, 0], offset: 2 } })
		const data = new DataTransfer()
		data.setData('text/plain', 'X')

		editor.insertData(data)

		expect(editor.children).toEqual([table(row('a0', 'b0'), row('a1', 'b1')), callout])
	})
})

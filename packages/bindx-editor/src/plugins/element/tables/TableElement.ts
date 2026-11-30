import { Editor as SlateEditor, Editor, Element as SlateElement, Element, Node as SlateNode, Node, NodeEntry, Path as SlatePath, Range as SlateRange, Transforms } from 'slate'
import { createEmptyTableRowElement, isTableRowElement, TableRowElement, tableRowElementType } from './TableRowElement.js'
import { BindxEditor } from '../../../editor/index.js'
import { gaugeTableColumnCount } from './gaugeTableColumnCount.js'
import { createEmptyTableCellElement, wrapTableCellInlines } from './TableCellElement.js'
import { EditorElementPlugin, ElementRenderer } from '../../../types/index.js'

export const tableElementType = 'table' as const

export interface TableElement extends SlateElement {
	type: typeof tableElementType
	children: SlateEditor['children']
}

export const isTableElement = (element: Node): element is TableElement => Element.isElement(element) && element.type === tableElementType

export const createEmptyTableElement = (rowCount = 3, columnCount = 2) => ({
	type: tableElementType,
	children: Array.from({ length: rowCount }, () => createEmptyTableRowElement(columnCount)),
})

export const getTableElementRowCount = (element: TableElement): number => {
	return element.children.length
}

export const getTableElementColumnCount = (element: TableElement): number => {
	const firstRow = element.children[0] as TableRowElement | undefined
	return firstRow?.children.length ?? 0
}

// Evens out a ragged row without losing text: an empty cell is dropped, otherwise both cells' blocks are kept.
const mergeIntoPreviousCell = (editor: SlateEditor, cellPath: SlatePath): void => {
	const previousCellPath = SlatePath.previous(cellPath)
	const cell = SlateNode.get(editor, cellPath)
	const previousCell = SlateNode.get(editor, previousCellPath)
	if (SlateElement.isElement(cell) && Editor.isEmpty(editor, cell)) {
		Transforms.removeNodes(editor, { at: cellPath })
		return
	}
	if (SlateElement.isElement(previousCell) && Editor.isEmpty(editor, previousCell)) {
		Transforms.removeNodes(editor, { at: previousCellPath })
		return
	}
	// Merging bare inlines would glue the texts together, and a mix of inlines and blocks is dropped by Slate.
	wrapTableCellInlines(editor, previousCellPath)
	wrapTableCellInlines(editor, cellPath)
	Transforms.mergeNodes(editor, { at: cellPath })
}

export const tableElementPlugin = ({ render }: {render: ElementRenderer<TableElement>}): EditorElementPlugin<TableElement> => ({
	type: tableElementType,
	render,
	normalizeNode: ({ editor, element, path, preventDefault }) => {
		if (element.children.length === 0) {
			Transforms.removeNodes(editor, { at: path })
			return preventDefault()
		}

		let didTransform = false
		for (const [child, childPath] of SlateNode.children(editor, path)) {
			if (SlateElement.isElement(child)) {
				if (!isTableRowElement(child)) {
					BindxEditor.ejectElement(editor, childPath)
					Transforms.setNodes(editor, { type: tableRowElementType }, { at: childPath })
					didTransform = true
				}
			} else {
				Transforms.removeNodes(editor, { at: path })
				return preventDefault()
			}
		}
		if (didTransform) {
			return preventDefault()
		}
		const columnCount = gaugeTableColumnCount(element)
		for (const [row, childPath] of SlateNode.children(editor, path) as Iterable<NodeEntry<TableRowElement>>) {
			const currentColumnCount = row.children.length
			if (currentColumnCount === columnCount) {
				continue
			}

			// For the first row, we prepend or insert at the start which in most cases will likely preserve the
			// already existing cells' positions.
			if (currentColumnCount > columnCount) {
				const shouldBiasTowardsStart = childPath[childPath.length - 1] === 0
				for (let i = columnCount; i < currentColumnCount; i++) {
					mergeIntoPreviousCell(editor, [...childPath, shouldBiasTowardsStart ? 1 : columnCount])
				}
			} else if (currentColumnCount < columnCount) {
				const shouldBiasTowardsStart = childPath[childPath.length - 1] === 0
				for (let i = currentColumnCount; i < columnCount; i++) {
					Transforms.insertNodes(editor, createEmptyTableCellElement(), {
						at: [...childPath, shouldBiasTowardsStart ? 0 : i],
					})
				}
			}
		}
	},
	canContainAnyBlocks: false,
	toggleElement: ({ editor }) => {
		const closestTableEntry = Editor.above(editor, {
			mode: 'lowest',
			match: matchedNode => SlateElement.isElement(matchedNode) && isTableElement(matchedNode),
		})
		if (closestTableEntry) {
			return
		}
		const { selection } = editor
		if (!selection || SlateRange.isExpanded(selection)) {
			return
		}

		const closestDefaultEntry: NodeEntry | undefined = Editor.above(editor, {
			at: selection.focus,
			mode: 'lowest',
			match: matchedNode => SlateElement.isElement(matchedNode) && editor.isDefaultElement(matchedNode),
		})
		if (!closestDefaultEntry) {
			return
		}
		const [closestDefault, closestDefaultPath] = closestDefaultEntry

		if (closestDefaultPath.length !== 1) {
			return // We only support tables at the very top level
		}

		Editor.withoutNormalizing(editor, () => {
			let targetPath: SlatePath
			if (SlateNode.string(closestDefault) === '') {
				Transforms.removeNodes(editor, {
					at: closestDefaultPath,
				})
				targetPath = closestDefaultPath
			} else {
				targetPath = [closestDefaultPath[0]! + 1]
			}
			const table = createEmptyTableElement()

			Transforms.insertNodes(editor, table, {
				at: targetPath,
			})
		})
	},
})

import { Editor as SlateEditor, Element, Element as SlateElement, Node, Path, Range, Text, Transforms } from 'slate'
import { BindxEditor } from '../../../editor/index.js'
import { tableRowElementType } from './TableRowElement.js'
import { EditorElementPlugin, ElementRenderer } from '../../../types/index.js'

export const tableCellElementType = 'tableCell' as const

export interface TableCellElement extends SlateElement {
	type: typeof tableCellElementType
	children: SlateEditor['children']
	headerScope?: 'row'
	justify?: 'start' | 'center' | 'end'
}

export const isTableCellElement = (element: Node): element is TableCellElement => Element.isElement(element) && element.type === tableCellElementType

export const createEmptyTableCellElement = () => ({
	type: tableCellElementType,
	children: [{ text: '' }],
})

// An edge outside the table counts too: deleting such a range merges the cell with the block outside.
export const isRangeAcrossTableCells = (editor: SlateEditor, range: Range): boolean => {
	const [startCell, endCell] = Range.edges(range).map(point => SlateEditor.above(editor, { at: point, match: isTableCellElement }))
	if (!startCell || !endCell) {
		return startCell !== endCell
	}
	return !Path.equals(startCell[1], endCell[1])
}

// A cell stores a lone paragraph as bare inlines, which makes the cell itself the lowest block, so a split
// there splits the cell. Wrapping the inlines in a default element first keeps the split inside the cell.
// The cell normalizer unwraps the element again, so callers wrap and split in one normalization pass.
export const wrapTableCellInlines = (editor: SlateEditor, cellPath: Path): void => {
	const cell = Node.get(editor, cellPath)
	if (!SlateElement.isElement(cell) || !SlateEditor.hasInlines(editor, cell)) {
		return
	}
	Transforms.wrapNodes(editor, editor.createDefaultElement([]), {
		at: SlateEditor.range(editor, cellPath),
		match: node => Text.isText(node) || (SlateElement.isElement(node) && editor.isInline(node)),
	})
}


export const tableCellElementPlugin = ({ render }: {render: ElementRenderer<TableCellElement>}): EditorElementPlugin<TableCellElement> => ({
	type: tableCellElementType,
	render,
	normalizeNode: ({ element, editor, path, preventDefault }) => {
		if (element.children.length === 1) {
			const onlyChild = element.children[0]
			if (SlateElement.isElement(onlyChild) && editor.isDefaultElement(onlyChild)) {
				Transforms.unwrapNodes(editor, {
					at: [...path, 0],
				})
				// The default normalization would see the stale block child and remove the unwrapped inlines.
				return preventDefault()
			}
		}
		if (!BindxEditor.hasParentOfType(editor, [element, path], tableRowElementType)) {
			Transforms.unwrapNodes(editor, { at: path })
			return preventDefault()
		}
		if (path[path.length - 1]! > 0 && element.headerScope) {
			Transforms.setNodes(editor, { headerScope: null }, { at: path })
			return preventDefault()
		}
	},
	canContainAnyBlocks: true,
	isDeleteBoundary: true,
})

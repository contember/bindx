import { Editor, Node } from 'slate'
import { isTableCellElement } from './TableCellElement.js'
import { isTableElement } from './TableElement.js'
import { isTableRowElement } from './TableRowElement.js'

// Tables do not nest, so a table pasted into a cell keeps only its cells' content, in order, one block per cell.
export const flattenTableElements = (editor: Editor, nodes: Node[]): Node[] =>
	nodes.flatMap((node): Node[] => {
		if (isTableElement(node) || isTableRowElement(node)) {
			return flattenTableElements(editor, node.children)
		}
		if (isTableCellElement(node)) {
			return Editor.hasInlines(editor, node)
				? [editor.createDefaultElement(node.children)]
				: flattenTableElements(editor, node.children)
		}
		return [node]
	})

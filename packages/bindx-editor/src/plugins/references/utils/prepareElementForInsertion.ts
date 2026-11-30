import { Editor, Element as SlateElement, Location, Node as SlateNode, NodeEntry, Path as SlatePath, Point, Range as SlateRange, Text, Transforms } from 'slate'
import { BindxEditor } from '../../../editor/index.js'
import { isElementWithReference } from '../elements/ElementWithReference.js'

// Returns the path to insert an element at: next to the inlines at the selection for an inline element,
// between blocks for a block element.
export const prepareElementForInsertion = (editor: Editor, isInline: boolean): SlatePath => {
	const selection = editor.selection

	let targetLocation: Location

	if (selection) {
		targetLocation = selection
	} else if (editor.children.length) {
		targetLocation = Editor.end(editor, [])
	} else {
		targetLocation = { path: [], offset: 0 }
	}

	if (SlateRange.isRange(targetLocation)) {
		if (SlateRange.isExpanded(targetLocation)) {
			// Through the editor method, so a deletion its plugins refuse (across table cells) is skipped
			// and the element goes to the end of the selection instead.
			Editor.deleteFragment(editor)
			targetLocation = editor.selection ? SlateRange.end(editor.selection) : SlateRange.end(targetLocation)
		} else {
			targetLocation = targetLocation.focus
		}
	}

	let targetPoint = targetLocation as Point

	if (isInline) {
		if (targetPoint.offset === 0) {
			return targetPoint.path
		}
		Transforms.splitNodes(editor, {
			at: targetPoint,
		})
		return SlatePath.next(targetPoint.path)
	}

	let closestBlock = BindxEditor.closestBlockEntry(editor, {
		at: targetPoint,
	})
	if (closestBlock && editor.canContainAnyBlocks(closestBlock[0])) {
		// A block container holding bare inlines (a table cell with one paragraph) would lose them next to a block,
		// so they are wrapped in a default element first and the block goes next to that.
		const targetPointRef = Editor.pointRef(editor, targetPoint)
		Transforms.wrapNodes(editor, editor.createDefaultElement([]), {
			at: Editor.range(editor, closestBlock[1]),
			match: node => Text.isText(node) || (SlateElement.isElement(node) && editor.isInline(node)),
		})
		targetPoint = targetPointRef.unref() ?? targetPoint
		closestBlock = BindxEditor.closestBlockEntry(editor, {
			at: targetPoint,
		})
	}
	if (!closestBlock) {
		return targetPoint.path
	}
	const [closestBlockElement, closestBlockPath] = closestBlock as NodeEntry<SlateElement>

	if (isElementWithReference(closestBlockElement)) {
		const newPath = SlatePath.next(closestBlockPath)
		Promise.resolve().then(() => {
			return Transforms.select(editor, newPath)
		}).catch(() => {})
		return newPath
	}

	if (SlateNode.string(closestBlockElement) === '') {
		Transforms.removeNodes(editor, {
			at: closestBlockPath,
		})
		return closestBlockPath
	}

	const [start, end] = Editor.edges(editor, closestBlockPath)

	if (Point.equals(start, targetPoint)) {
		return closestBlockPath
	} else if (Point.equals(end, targetPoint)) {
		return SlatePath.next(closestBlockPath)
	} else {
		Transforms.splitNodes(editor, {
			at: targetPoint,
		})
		return SlatePath.next(SlatePath.parent(targetPoint.path))
	}
}

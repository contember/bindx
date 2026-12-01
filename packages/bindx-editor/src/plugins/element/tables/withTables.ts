import { Editor, Element, Location, Node as SlateNode, NodeEntry, Path as SlatePath, Point, Range as SlateRange, Text, Transforms } from 'slate'
import { ReactEditor } from 'slate-react'
import { BindxEditor } from '../../../editor/index.js'
import { isRangeAcrossTableCells, isTableCellElement, TableCellElement, tableCellElementPlugin, wrapTableCellInlines } from './TableCellElement.js'
import { flattenTableElements } from './flattenTableElements.js'
import { getTableElementColumnCount, getTableElementRowCount, TableElement, tableElementPlugin } from './TableElement.js'
import { getTableCellCoordinates, selectTableCellContents } from './TableElementSelection.js'
import { tableHTMLDeserializer } from './TableHtmlDeserializer.js'
import { TableModifications } from './TableModifications.js'
import { TableRowElement, tableRowElementPlugin } from './TableRowElement.js'
import { ElementRenderer } from '../../../types/index.js'

export const withTables = ({ renderTable, renderTableCell, renderTableRow }: {
	renderTable: ElementRenderer<TableElement>
	renderTableCell: ElementRenderer<TableCellElement>
	renderTableRow: ElementRenderer<TableRowElement>
}) => <E extends Editor>(editor: E): E => {
	const {
		delete: deleteRange,
		deleteFragment,
		insertBreak,
		insertSoftBreak,
		insertFragment,
		insertText,
		insertTextData,
		onCompositionStart,
		onKeyDown,
	} = editor

	// The cell holding the whole selection; inserts there wrap the cell's inlines first (see wrapTableCellInlines).
	const selectedTableCellPath = (): SlatePath | undefined => {
		const selection = editor.selection
		return selection ? Editor.above(editor, { at: selection, match: isTableCellElement })?.[1] : undefined
	}

	const isExpandedAcrossTableCells = (range: SlateRange): boolean =>
		SlateRange.isExpanded(range) && isRangeAcrossTableCells(editor, Editor.unhangRange(editor, range))

	// Deleting a range across cells merges and drops cells, shifting the rest, so every edit that deletes the
	// selection (typing, deleting, pasting) is refused over it. A range hanging into the next cell (a triple-click)
	// is first trimmed to the cell it selects.
	const prepareSelectionForEdit = (): boolean => {
		const selection = editor.selection
		if (!selection || SlateRange.isCollapsed(selection)) {
			return true
		}
		const range = Editor.unhangRange(editor, selection)
		if (isRangeAcrossTableCells(editor, range)) {
			return false
		}
		if (Editor.above(editor, { at: range, match: isTableCellElement })) {
			Transforms.select(editor, range)
		}
		return true
	}

	// The range slate's delete removes. A caret extends by the unit, except inside a void, which is removed alone.
	// Backspace outside a cell is left to slate: it merges the block into the last cell and keeps the table.
	const getDeletedRange = (at: Location, options: Parameters<Editor['delete']>[0]): SlateRange | undefined => {
		const point = SlateRange.isRange(at) && SlateRange.isCollapsed(at) ? at.anchor : at
		if (Point.isPoint(point)) {
			if (!options?.voids && Editor.void(editor, { at: point, mode: 'highest' })) {
				return undefined
			}
			if (options?.reverse && !Editor.above(editor, { at: point, match: isTableCellElement })) {
				return undefined
			}
			const unitOptions = { unit: options?.unit ?? 'character', distance: options?.distance ?? 1 }
			const target = options?.reverse
				? Editor.before(editor, point, unitOptions) ?? Editor.start(editor, [])
				: Editor.after(editor, point, unitOptions) ?? Editor.end(editor, [])
			return { anchor: point, focus: target }
		}
		if (!SlateRange.isRange(point)) {
			return undefined
		}
		// Unhung as slate's delete does: not when hanging is set or the range ends at the end of the document.
		const isDeletedAsIs = options?.hanging || Point.equals(SlateRange.end(point), Editor.end(editor, []))
		return isDeletedAsIs ? point : Editor.unhangRange(editor, point, { voids: options?.voids })
	}

	editor.registerElement(tableElementPlugin({ render: renderTable }))
	editor.registerElement(tableCellElementPlugin({ render: renderTableCell }))
	editor.registerElement(tableRowElementPlugin({ render: renderTableRow }))

	editor.htmlDeserializer.registerPlugin(tableHTMLDeserializer)

	Object.assign<Editor, Partial<Editor>>(editor, {
		insertBreak: () => {
			if (!prepareSelectionForEdit()) {
				return
			}
			// The split below keeps the selected text, so a selection inside a cell is deleted first, as slate does elsewhere.
			if (editor.selection && SlateRange.isExpanded(editor.selection) && selectedTableCellPath()) {
				Editor.deleteFragment(editor)
			}
			const closestBlockEntry = BindxEditor.closestBlockEntry(editor)
			if (closestBlockEntry && isTableCellElement(closestBlockEntry[0])) {
				const selection = editor.selection
				const [, closestBlockPath] = closestBlockEntry

				if (!selection) {
					return insertBreak()
				}

				return Editor.withoutNormalizing(editor, () => {
					wrapTableCellInlines(editor, closestBlockPath)

					const relative = SlatePath.relative(selection.focus.path, closestBlockPath)
					Transforms.splitNodes(editor, {
						// The zero should be the newly created default element.
						at: {
							path: [...closestBlockPath, 0, ...relative],
							offset: selection.focus.offset,
						},
						always: true,
					})
				})
			}
			insertBreak()
		},
		insertFragment: (fragment, options) => {
			// An explicit location is not tracked through the wrap, so only a selection-based insert is redirected.
			if (options?.at) {
				return insertFragment(fragment, options)
			}
			if (!prepareSelectionForEdit()) {
				return
			}
			const cellPath = selectedTableCellPath()
			if (!cellPath) {
				return insertFragment(fragment, options)
			}
			Editor.withoutNormalizing(editor, () => {
				wrapTableCellInlines(editor, cellPath)
				insertFragment(flattenTableElements(editor, fragment), options)
			})
		},
		insertSoftBreak: () => {
			if (prepareSelectionForEdit()) {
				insertSoftBreak()
			}
		},
		insertText: (text, options) => {
			const at = options?.at
			if (at && SlateRange.isRange(at) && isExpandedAcrossTableCells(at)) {
				return
			}
			if (at || prepareSelectionForEdit()) {
				insertText(text, options)
			}
		},
		insertTextData: data => {
			if (!prepareSelectionForEdit()) {
				return false
			}
			const cellPath = selectedTableCellPath()
			if (!cellPath) {
				return insertTextData(data)
			}
			let isInserted = false
			Editor.withoutNormalizing(editor, () => {
				wrapTableCellInlines(editor, cellPath)
				isInserted = insertTextData(data)
			})
			return isInserted
		},
		deleteFragment: options => {
			if (prepareSelectionForEdit()) {
				deleteFragment(options)
			}
		},
		// Every delete ends here: Backspace and Delete at a cell edge, and slate-react's drop handler, which calls
		// Transforms.delete, not deleteFragment.
		delete: options => {
			const at = options?.at ?? editor.selection
			const range = at ? getDeletedRange(at, options) : undefined
			if (range && isRangeAcrossTableCells(editor, range)) {
				return
			}
			deleteRange(options)
		},
		// The browser replaces its own selection with the composed text and a composition cannot be cancelled,
		// so over a range across cells the caret moves to the focus first and the text stays in one cell.
		onCompositionStart: event => {
			const selection = editor.selection
			if (selection && isExpandedAcrossTableCells(selection)) {
				const caret = { anchor: selection.focus, focus: selection.focus }
				Transforms.select(editor, caret)
				const domSelection = ReactEditor.getWindow(editor).getSelection()
				domSelection?.removeAllRanges()
				domSelection?.addRange(ReactEditor.toDOMRange(editor, caret))
			}
			onCompositionStart(event)
		},
		onKeyDown: event => {
			const selection = editor.selection
			if (
				!selection ||
				!(
					event.key === 'Tab' ||
					event.key === 'ArrowUp' ||
					event.key === 'ArrowRight' ||
					event.key === 'ArrowDown' ||
					event.key === 'ArrowLeft' ||
					event.key === 'Enter' ||
					event.key === 'Backspace'
				)
			) {
				return onKeyDown(event)
			}
			const closestBlockEntry = BindxEditor.closestBlockEntry(editor, { at: selection })

			if (!closestBlockEntry) {
				return onKeyDown(event)
			}
			let cellElement: TableCellElement
			let cellPath: SlatePath

			if (!isTableCellElement(closestBlockEntry[0])) {
				const parent = SlateNode.parent(editor, closestBlockEntry[1])
				if (Element.isElement(closestBlockEntry[0]) && editor.isDefaultElement(closestBlockEntry[0]) && isTableCellElement(parent)) {
					cellElement = parent
					cellPath = SlatePath.parent(closestBlockEntry[1])
				} else {
					return onKeyDown(event)
				}
			} else {
				[cellElement, cellPath] = closestBlockEntry
			}
			if (cellPath.length < 3) {
				return onKeyDown(event)
			}
			const [rowIndex, columnIndex] = getTableCellCoordinates(editor, cellElement)
			const tablePath = cellPath.slice(0, -2)
			const tableElement = SlateNode.get(editor, tablePath) as TableElement
			const rowCount = getTableElementRowCount(tableElement)
			const columnCount = getTableElementColumnCount(tableElement)

			if (rowCount === 0 || columnCount === 0) {
				return
			}

			const moveSelectionBeforeTable = () => {
				const pointBeforeTable = Editor.before(editor, tablePath)
				if (!pointBeforeTable) {
					return onKeyDown(event)
				}
				event.preventDefault()
				return Transforms.select(editor, pointBeforeTable)
			}
			const moveSelectionAfterTable = () => {
				const pointAfterTable = Editor.after(editor, tablePath)
				if (!pointAfterTable) {
					return onKeyDown(event)
				}
				event.preventDefault()
				return Transforms.select(editor, pointAfterTable)
			}

			if (event.key === 'Tab') {
				if (event.shiftKey) {
					// Moving backwards
					if (columnIndex > 0) {
						event.preventDefault()
						return selectTableCellContents(editor, tablePath, rowIndex, columnIndex - 1)
					} else if (columnIndex === 0) {
						if (rowIndex > 0) {
							event.preventDefault()
							return selectTableCellContents(editor, tablePath, rowIndex - 1, columnCount - 1)
						}
						return moveSelectionBeforeTable()
					}
				} else {
					// Moving forwards
					if (columnIndex < columnCount - 1) {
						event.preventDefault()
						return selectTableCellContents(editor, tablePath, rowIndex, columnIndex + 1)
					} else if (columnIndex === columnCount - 1) {
						// We're at the right edge of the table
						if (rowIndex < rowCount - 1) {
							event.preventDefault()
							return selectTableCellContents(editor, tablePath, rowIndex + 1, 0)
						} else if (rowIndex === rowCount - 1) {
							return moveSelectionAfterTable()
						}
					}
				}
			}

			if (event.key === 'ArrowLeft') {
				if (!SlateRange.isCollapsed(selection)) {
					return onKeyDown(event)
				}
				if (Point.equals(selection.focus, Editor.start(editor, cellPath))) {
					if (columnIndex > 0) {
						event.preventDefault()
						return Transforms.select(editor, Editor.end(editor, [...tablePath, rowIndex, columnIndex - 1]))
					} else if (columnIndex === 0) {
						if (rowIndex > 0) {
							event.preventDefault()
							return Transforms.select(editor, Editor.end(editor, [...tablePath, rowIndex - 1, columnCount - 1]))
						}
						return moveSelectionBeforeTable()
					}
				}
			} else if (event.key === 'ArrowRight') {
				if (!SlateRange.isCollapsed(selection)) {
					return onKeyDown(event)
				}
				if (Point.equals(selection.focus, Editor.end(editor, cellPath))) {
					if (columnIndex < columnCount - 1) {
						event.preventDefault()
						return Transforms.select(editor, Editor.start(editor, [...tablePath, rowIndex, columnIndex + 1]))
					} else if (columnIndex === columnCount - 1) {
						if (rowIndex < rowCount - 1) {
							event.preventDefault()
							return Transforms.select(editor, Editor.start(editor, [...tablePath, rowIndex + 1, 0]))
						} else if (rowIndex === rowCount - 1) {
							return moveSelectionAfterTable()
						}
					}
				}
			} else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
				const withinDefault = editor.isDefaultElement(closestBlockEntry[0])
				if (withinDefault) {
					const relative = SlatePath.relative(closestBlockEntry[1], cellPath)
					const defaultIndex = relative[0]
					if (
						(event.key === 'ArrowUp' && defaultIndex !== 0) ||
						(event.key === 'ArrowDown' && defaultIndex !== cellElement.children.length - 1)
					) {
						return onKeyDown(event)
					}
				}
				if (event.key === 'ArrowUp') {
					if (rowIndex > 0) {
						event.preventDefault()
						const rowAboveEndPoint = Editor.end(editor, [...tablePath, rowIndex - 1, columnIndex])

						if (!SlateRange.isCollapsed(selection)) {
							return Transforms.select(editor, rowAboveEndPoint)
						}
						const minOffset = Math.min(selection.focus.offset, rowAboveEndPoint.offset)
						return Transforms.select(editor, {
							path: rowAboveEndPoint.path,
							offset: minOffset,
						})
					}
					return moveSelectionBeforeTable()
				} else if (event.key === 'ArrowDown') {
					if (rowIndex < rowCount - 1) {
						event.preventDefault()
						const rowBelowStatPoint = Editor.start(editor, [...tablePath, rowIndex + 1, columnIndex])

						if (!SlateRange.isCollapsed(selection)) {
							return Transforms.select(editor, rowBelowStatPoint)
						}
						const [rowBelowStatPointNode] = Editor.node(editor, rowBelowStatPoint) as NodeEntry<Text>

						return Transforms.select(editor, {
							path: rowBelowStatPoint.path,
							offset: Math.min(selection.focus.offset, rowBelowStatPointNode.text.length),
						})
					}
					return moveSelectionAfterTable()
				}
			} else if (event.ctrlKey || event.metaKey) {
				if (event.key === 'Backspace') {
					event.preventDefault()

					if (event.altKey) {
						TableModifications.deleteTableColumn(editor, tableElement, columnIndex)

						if (columnCount > 1) {
							const columnBefore = Editor.start(editor, [...tablePath, rowIndex, Math.max(0, columnIndex - 1)])

							return Transforms.select(editor, columnBefore)
						} else {
							return moveSelectionBeforeTable()
						}
					} else {
						TableModifications.deleteTableRow(editor, tableElement, rowIndex)

						if (rowCount > 1) {
							const rowAbove = Editor.start(editor, [...tablePath, Math.max(0, rowIndex - 1), columnIndex])

							return Transforms.select(editor, rowAbove)
						} else {
							return moveSelectionBeforeTable()
						}
					}
				} else if (event.key === 'Enter') {
					event.preventDefault()

					if (event.altKey) {
						if (event.shiftKey) {
							TableModifications.addTableColumn(editor, tableElement, columnIndex)
							const columnBefore = Editor.start(editor, [...tablePath, rowIndex, Math.max(0, columnIndex)])

							return Transforms.select(editor, columnBefore)
						} else {
							TableModifications.addTableColumn(editor, tableElement, columnIndex + 1)
							const columnAfter = Editor.start(editor, [...tablePath, rowIndex, columnIndex + 1])

							return Transforms.select(editor, columnAfter)
						}
					} else {
						if (event.shiftKey) {
							TableModifications.addTableRow(editor, tableElement, rowIndex)
							const rowAbove = Editor.start(editor, [...tablePath, Math.max(0, rowIndex), columnIndex])

							return Transforms.select(editor, rowAbove)
						} else {
							TableModifications.addTableRow(editor, tableElement, rowIndex + 1)
							const rowBelowStat = Editor.start(editor, [...tablePath, rowIndex + 1, columnIndex])

							return Transforms.select(editor, rowBelowStat)
						}
					}
				}
			}
			onKeyDown(event)
		},

	})

	return editor
}

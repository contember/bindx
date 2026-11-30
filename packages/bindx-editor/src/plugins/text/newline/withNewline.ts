import { Editor } from 'slate'
import type { EditorPlugin } from '../../../types/plugins.js'

export const withNewline = (): EditorPlugin => editor => {
	const { onKeyDown } = editor
	editor.onKeyDown = e => {
		if (e.key !== 'Enter' || !e.shiftKey) {
			return onKeyDown(e)
		}
		e.preventDefault()
		Editor.insertText(editor, '\n')
	}
}

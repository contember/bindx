// Regression test for <issue-url — filled in after Step 7>
import { describe, expect, test } from 'bun:test'
import { createEditorWithEssentials, paragraphElementType, Transforms, withParagraphs } from '@contember/bindx-editor'

// A `<p>` whose only child is an element no plugin deserializes (a picture, an empty `<p></p>`)
// must still become a valid Slate element with a text leaf, or `insertFragment` throws.
const pasteHtml = (html: string) => {
	const editor = createEditorWithEssentials({ defaultElementType: paragraphElementType })
	withParagraphs({ render: () => null })(editor)
	editor.children = [{ type: paragraphElementType, children: [{ text: 'A' }] } as any]
	Transforms.select(editor, { path: [0, 0], offset: 1 })
	editor.insertData({ getData: (type: string) => (type === 'text/html' ? html : '') } as DataTransfer)
	return editor
}

describe('paste of a paragraph without text', () => {
	test('should deserialize a <p> holding only a picture as a paragraph with an empty text leaf', () => {
		const editor = createEditorWithEssentials({ defaultElementType: paragraphElementType })
		withParagraphs({ render: () => null })(editor)
		const doc = new DOMParser().parseFromString('<p>X</p><p><img src="a.png"></p>', 'text/html')
		const blocks = editor.htmlDeserializer.deserializeBlocks(Array.from(doc.body.childNodes), {})
		expect(blocks[1]).toEqual({ type: paragraphElementType, children: [{ text: '' }] } as any)
	})

	test('should paste such a paragraph without throwing', () => {
		expect(() => pasteHtml('<p>X</p><p><img src="a.png"></p>')).not.toThrow()
	})
})

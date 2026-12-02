import type { BindxSchemaNames } from './types'

export const schemaNames: BindxSchemaNames = {
	"entities": {
		"Article": {
			"name": "Article",
			"fields": {
				"id": {
					"type": "column",
					"columnType": "Uuid"
				},
				"title": {
					"type": "column",
					"columnType": "String"
				},
				"content": {
					"type": "column",
					"columnType": "Json"
				},
				"richContent": {
					"type": "column",
					"columnType": "Json"
				},
				"publishedAt": {
					"type": "column",
					"columnType": "DateTime"
				},
				"author": {
					"type": "one",
					"entity": "Author",
					"nullable": true,
					"inverse": "articles"
				},
				"location": {
					"type": "one",
					"entity": "Location",
					"nullable": true
				},
				"tags": {
					"type": "many",
					"entity": "Tag",
					"relationKind": "manyHasMany",
					"inverse": "articles"
				},
				"contentReferences": {
					"type": "many",
					"entity": "ContentReference",
					"relationKind": "oneHasMany",
					"nullable": true,
					"inverse": "article"
				},
				"blocks": {
					"type": "many",
					"entity": "ArticleBlock",
					"relationKind": "oneHasMany",
					"nullable": true,
					"inverse": "article"
				}
			},
			"scalars": [
				"id",
				"title",
				"content",
				"richContent",
				"publishedAt"
			]
		},
		"ArticleBlock": {
			"name": "ArticleBlock",
			"fields": {
				"id": {
					"type": "column",
					"columnType": "Uuid"
				},
				"article": {
					"type": "one",
					"entity": "Article",
					"nullable": true,
					"inverse": "blocks"
				},
				"blockType": {
					"type": "column",
					"columnType": "String"
				},
				"order": {
					"type": "column",
					"columnType": "Integer"
				},
				"textContent": {
					"type": "column",
					"columnType": "String"
				},
				"imageUrl": {
					"type": "column",
					"columnType": "String"
				}
			},
			"scalars": [
				"id",
				"blockType",
				"order",
				"textContent",
				"imageUrl"
			]
		},
		"Author": {
			"name": "Author",
			"fields": {
				"id": {
					"type": "column",
					"columnType": "Uuid"
				},
				"name": {
					"type": "column",
					"columnType": "String"
				},
				"email": {
					"type": "column",
					"columnType": "String"
				},
				"bio": {
					"type": "column",
					"columnType": "String"
				},
				"articles": {
					"type": "many",
					"entity": "Article",
					"relationKind": "oneHasMany",
					"nullable": true,
					"inverse": "author"
				}
			},
			"scalars": [
				"id",
				"name",
				"email",
				"bio"
			]
		},
		"ContentReference": {
			"name": "ContentReference",
			"fields": {
				"id": {
					"type": "column",
					"columnType": "Uuid"
				},
				"article": {
					"type": "one",
					"entity": "Article",
					"nullable": true,
					"inverse": "contentReferences"
				},
				"type": {
					"type": "column",
					"columnType": "String"
				},
				"imageUrl": {
					"type": "column",
					"columnType": "String"
				},
				"caption": {
					"type": "column",
					"columnType": "String"
				},
				"quoteText": {
					"type": "column",
					"columnType": "String"
				},
				"quoteAuthor": {
					"type": "column",
					"columnType": "String"
				},
				"embedUrl": {
					"type": "column",
					"columnType": "String"
				},
				"embedType": {
					"type": "column",
					"columnType": "String"
				},
				"calloutText": {
					"type": "column",
					"columnType": "String"
				},
				"calloutVariant": {
					"type": "column",
					"columnType": "String"
				}
			},
			"scalars": [
				"id",
				"type",
				"imageUrl",
				"caption",
				"quoteText",
				"quoteAuthor",
				"embedUrl",
				"embedType",
				"calloutText",
				"calloutVariant"
			]
		},
		"Location": {
			"name": "Location",
			"fields": {
				"id": {
					"type": "column",
					"columnType": "Uuid"
				},
				"lat": {
					"type": "column",
					"columnType": "Double"
				},
				"lng": {
					"type": "column",
					"columnType": "Double"
				},
				"label": {
					"type": "column",
					"columnType": "String"
				}
			},
			"scalars": [
				"id",
				"lat",
				"lng",
				"label"
			]
		},
		"Tag": {
			"name": "Tag",
			"fields": {
				"id": {
					"type": "column",
					"columnType": "Uuid"
				},
				"name": {
					"type": "column",
					"columnType": "String"
				},
				"color": {
					"type": "column",
					"columnType": "String"
				},
				"articles": {
					"type": "many",
					"entity": "Article",
					"relationKind": "manyHasMany",
					"inverse": "tags"
				}
			},
			"scalars": [
				"id",
				"name",
				"color"
			]
		}
	},
	"enums": {}
}

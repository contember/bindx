import { entityDef } from '@contember/bindx'
import { schemaNamesToDef } from '@contember/bindx-react'
import type { Article, ArticleBlock, Author, ContentReference, Location, Tag } from './entities'
import { schemaNames } from './names'

const schemaDef = schemaNamesToDef(schemaNames)

export const schema = {
	Article: entityDef<Article>('Article', schemaDef),
	ArticleBlock: entityDef<ArticleBlock>('ArticleBlock', schemaDef),
	Author: entityDef<Author>('Author', schemaDef),
	ContentReference: entityDef<ContentReference>('ContentReference', schemaDef),
	Location: entityDef<Location>('Location', schemaDef),
	Tag: entityDef<Tag>('Tag', schemaDef),
} as const

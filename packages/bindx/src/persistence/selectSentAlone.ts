import type { DirtyEntity } from './ChangeRegistry.js'
import type { CollectedNestedCreate } from './MutationCollector.js'
import { entityIdentityKey } from './PersistExecution.js'

/**
 * The entities sent as a mutation of their own: every one no other collection nested.
 * A create that nesting never reaches from those sits in a cycle of creates nesting each
 * other (a new owner whose new item points back at it); the first one is sent alone too.
 * Keeps the order of {@link entities}.
 */
export function selectSentAlone(entities: readonly DirtyEntity[], nestedCreates: readonly CollectedNestedCreate[]): DirtyEntity[] {
	const childrenOf = new Map<string, string[]>()
	for (const create of nestedCreates) {
		const parentKey = entityIdentityKey(create.parentEntityType, create.parentEntityId)
		const children = childrenOf.get(parentKey) ?? []
		children.push(entityIdentityKey(create.entityType, create.entityId))
		childrenOf.set(parentKey, children)
	}
	const nested = new Set(nestedCreates.map(create => entityIdentityKey(create.entityType, create.entityId)))
	const sentAlone = new Set<string>()
	const reached = new Set<string>()
	const send = (key: string): void => {
		sentAlone.add(key)
		const stack = [key]
		while (stack.length > 0) {
			const current = stack.pop()!
			if (reached.has(current)) continue
			reached.add(current)
			stack.push(...(childrenOf.get(current) ?? []))
		}
	}
	for (const entity of entities) {
		const key = entityIdentityKey(entity.entityType, entity.entityId)
		if (entity.changeType !== 'create' || !nested.has(key)) send(key)
	}
	for (const entity of entities) {
		const key = entityIdentityKey(entity.entityType, entity.entityId)
		if (!reached.has(key)) send(key)
	}
	return entities.filter(entity => sentAlone.has(entityIdentityKey(entity.entityType, entity.entityId)))
}

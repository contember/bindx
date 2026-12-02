import type { DirtyEntity } from './ChangeRegistry.js'
import type { CollectedNestedCreate } from './MutationCollector.js'
import { entityIdentityKey } from './PersistExecution.js'

/** Which entity key nests which, over every create site of a collection. */
interface NestingGraph {
	readonly childrenOf: ReadonlyMap<string, readonly string[]>
	readonly parentsOf: ReadonlyMap<string, readonly string[]>
}

/**
 * The entities sent as a mutation of their own: every one no other collection nested.
 * A create that nesting never reaches from those is nested by a cycle of creates nesting
 * each other (a new owner whose new item points back at it); one member of that cycle is
 * sent alone too. Keeps the order of {@link entities}.
 */
export function selectSentAlone(entities: readonly DirtyEntity[], nestedCreates: readonly CollectedNestedCreate[]): DirtyEntity[] {
	const graph = nestingGraphOf(nestedCreates)
	const entityKeys = new Set(entities.map(entity => entityIdentityKey(entity.entityType, entity.entityId)))
	const sentAlone = new Set<string>()
	const reached = new Set<string>()
	for (const entity of entities) {
		const key = entityIdentityKey(entity.entityType, entity.entityId)
		if (entity.changeType === 'create' && graph.parentsOf.has(key)) continue
		sentAlone.add(key)
		markReached(graph, key, reached)
	}
	for (const entity of entities) {
		const key = entityIdentityKey(entity.entityType, entity.entityId)
		if (reached.has(key)) continue
		const above = cycleMemberAbove(graph, key, reached)
		// A cycle outside the persisted entities cannot be sent; the create itself goes instead.
		const member = entityKeys.has(above) ? above : key
		sentAlone.add(member)
		markReached(graph, member, reached)
	}
	return entities.filter(entity => sentAlone.has(entityIdentityKey(entity.entityType, entity.entityId)))
}

function nestingGraphOf(nestedCreates: readonly CollectedNestedCreate[]): NestingGraph {
	const childrenOf = new Map<string, string[]>()
	const parentsOf = new Map<string, string[]>()
	const link = (edges: Map<string, string[]>, from: string, to: string): void => {
		const targets = edges.get(from)
		if (targets) targets.push(to)
		else edges.set(from, [to])
	}
	for (const create of nestedCreates) {
		const parentKey = entityIdentityKey(create.parentEntityType, create.parentEntityId)
		const childKey = entityIdentityKey(create.entityType, create.entityId)
		link(childrenOf, parentKey, childKey)
		link(parentsOf, childKey, parentKey)
	}
	return { childrenOf, parentsOf }
}

/** Marks the entity and everything nested in it, transitively. */
function markReached(graph: NestingGraph, key: string, reached: Set<string>): void {
	const stack = [key]
	for (let current = stack.pop(); current !== undefined; current = stack.pop()) {
		if (reached.has(current)) continue
		reached.add(current)
		stack.push(...(graph.childrenOf.get(current) ?? []))
	}
}

/**
 * Climbs the unreached nesters of an unreached create. Every nester of an unreached create
 * is unreached too, so the climb ends on a member of the cycle that nests it.
 */
function cycleMemberAbove(graph: NestingGraph, key: string, reached: ReadonlySet<string>): string {
	const climbed = new Set<string>()
	let current = key
	while (!climbed.has(current)) {
		climbed.add(current)
		const nester = graph.parentsOf.get(current)?.find(parentKey => !reached.has(parentKey))
		if (nester === undefined) return current
		current = nester
	}
	return current
}

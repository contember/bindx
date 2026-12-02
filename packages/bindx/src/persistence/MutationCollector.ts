import { type SnapshotStore, isPersistedId, isTempId } from '../store/SnapshotStore.js'
import type { EntitySnapshot } from '../store/snapshots.js'
import type { MutationSchemaProvider } from './MutationSchemaProvider.js'
import type { MutationDataCollector } from './types.js'
import { deepEqual } from '../utils/deepEqual.js'
import { type CreateSite, type SharedCreate, type SharedCreateStrategy, isPlanCurrent, isSameSite, nonCarrierStrategyFor, planSharedCreate } from './sharedCreates.js'

/**
 * Result of collecting mutations for an entity
 */
export interface EntityMutationResult {
	/** Type of mutation: create, update, or delete */
	type: 'create' | 'update' | 'delete'
	/** Entity type name */
	entityType: string
	/** Entity ID (may be temp ID for creates) */
	entityId: string
	/** The mutation data (for create/update) */
	data?: Record<string, unknown>
}

export interface CollectedNestedEntity {
	readonly entityType: string
	readonly entityId: string
}

export interface CollectedHasOneChange {
	readonly entityType: string
	readonly entityId: string
	readonly fieldName: string
	readonly transition:
		| { readonly operation: 'connect'; readonly targetId: string }
		| { readonly operation: 'create'; readonly targetId: string }
		| { readonly operation: 'disconnect'; readonly targetId: string }
		| { readonly operation: 'delete'; readonly targetId: string }
}

export interface CollectedHasManyChange {
	readonly entityType: string
	readonly entityId: string
	readonly fieldName: string
	readonly additions: readonly { readonly itemId: string; readonly kind: 'created' | 'connected' }[]
	readonly removals: readonly { readonly itemId: string; readonly type: 'delete' | 'disconnect' }[]
	/** Created additions that a fold creates at another site; they join this list through their owner link. */
	readonly joinedItemIds: readonly string[]
}

export interface CollectedRelationField {
	readonly entityType: string
	readonly entityId: string
	readonly fieldName: string
	readonly relationType: 'hasOne' | 'hasMany'
	readonly targetEntityType: string
}

export interface CollectedNestedCreate {
	readonly parentEntityType: string
	readonly parentEntityId: string
	readonly fieldName: string
	readonly relationType: 'hasOne' | 'hasMany'
	readonly entityType: string
	readonly entityId: string
	readonly createData: Readonly<Record<string, unknown>>
	/** Ids of rows the list holds or connects; the response rows no create op of the list produced. */
	readonly knownServerIds: readonly string[]
}

interface OmittedField {
	readonly fieldName: string
	readonly parentId: string
}

export interface DeferredRelationField {
	readonly entityType: string
	readonly entityId: string
	readonly fieldName: string
}

export interface CollectedNestedUpdate {
	readonly parentEntityType: string
	readonly parentEntityId: string
	readonly fieldName: string
	readonly relationType: 'hasOne' | 'hasMany'
	readonly entityType: string
	readonly entityId: string
	readonly data: Readonly<Record<string, unknown>>
}

/**
 * MutationCollector builds Contember-compatible mutation input
 * by collecting changes from SnapshotStore including:
 * - Scalar field changes
 * - Has-one relation operations (connect, disconnect, delete, create, update)
 * - Has-many relation operations (connect, disconnect, delete, create, update)
 * - Entity creates and deletes
 *
 * This is a unified implementation that works with any schema provider
 * implementing MutationSchemaProvider interface (SchemaRegistry, Contember SchemaNames via adapter).
 */
export class MutationCollector implements MutationDataCollector {
	/** Entities with their own top-level mutation; only their nested update is skipped. */
	private excludedEntityIds: ReadonlySet<string> = new Set()
	/** Entities vetoed by an `entity:persisting` interceptor; nothing is emitted for them. */
	private vetoedEntityIds: ReadonlySet<string> = new Set()
	/**
	 * Relation items whose op was dropped because the item is vetoed, keyed by relation
	 * key (`Type:id:field`). The commit step leaves exactly these pending, so the planned
	 * create/delete is sent once the veto is lifted instead of being committed unsent.
	 */
	private readonly _suppressedRelationItems = new Map<string, Set<string>>()
	private readonly _nestedEntityIds: Set<string> = new Set()
	/** Maps nested entity temp IDs to their entity types for post-persist processing */
	private readonly _nestedEntityTypes: Map<string, string> = new Map()
	private readonly _nestedEntities = new Map<string, CollectedNestedEntity>()
	private readonly _hasOneChanges: CollectedHasOneChange[] = []
	private readonly _hasManyChanges: CollectedHasManyChange[] = []
	private readonly _relationFields = new Map<string, CollectedRelationField>()
	private readonly _nestedCreates: CollectedNestedCreate[] = []
	private readonly _nestedUpdates: CollectedNestedUpdate[] = []
	private readonly _deferredRelationFields: DeferredRelationField[] = []
	/**
	 * Entities whose data collection is still on the stack. A schema may point two
	 * hasOne relations back at each other (`page.publishedRevision` ↔ `revision.page`),
	 * and once both sides are in the store the nested-update walk would recurse until
	 * the stack blows. Re-entering an entity means an ancestor frame already emits its
	 * changes, so the inner edge contributes nothing (see issue #88).
	 */
	private readonly _collecting = new Set<string>()
	/** Every site where this session reached a temp entity it creates inline, by entity key. */
	private readonly _createSites = new Map<string, { readonly entityType: string; readonly entityId: string; readonly sites: CreateSite[] }>()
	/** How each shared temp entity is created once. Survives the re-collections of one persist. */
	private readonly _sharedCreatePlan = new Map<string, SharedCreateStrategy>()

	constructor(
		private readonly store: SnapshotStore,
		private readonly schemaProvider: MutationSchemaProvider,
	) {}

	/** Creates an isolated collection session for one persist operation. */
	forkSession(): MutationCollector {
		return new MutationCollector(this.store, this.schemaProvider)
	}

	private entityKey(entityType: string, entityId: string): string {
		return `${entityType}:${entityId}`
	}

	/**
	 * Sets entity IDs that get their own top-level mutation, so their nested
	 * update is skipped to avoid duplicate changes. Relation operations that only
	 * exist on the parent (delete, disconnect) are still emitted for them.
	 */
	setExcludedEntities(ids: ReadonlySet<string>): void {
		this.excludedEntityIds = ids
		this._nestedEntityIds.clear()
		this._nestedEntityTypes.clear()
		this._suppressedRelationItems.clear()
		this._nestedEntities.clear()
		this._hasOneChanges.length = 0
		this._hasManyChanges.length = 0
		this._relationFields.clear()
		this._nestedCreates.length = 0
		this._nestedUpdates.length = 0
		this._deferredRelationFields.length = 0
		this._collecting.clear()
		this._createSites.clear()
	}

	setExcludedEntityKeys(keys: ReadonlySet<string>): void {
		this.setExcludedEntities(keys)
	}

	/**
	 * Sets entity IDs vetoed by an `entity:persisting` interceptor. Unlike excluded
	 * entities they have no top-level mutation either, so every nested operation
	 * that would write them — create, update or delete — is dropped.
	 */
	setVetoedEntities(ids: ReadonlySet<string>): void {
		this.vetoedEntityIds = ids
	}

	setVetoedEntityKeys(keys: ReadonlySet<string>): void {
		this.vetoedEntityIds = keys
	}

	/**
	 * Returns IDs of entities that were included as nested inline creates
	 * inside another entity's mutation data. These entities don't need
	 * their own standalone top-level mutations.
	 */
	getNestedEntityIds(): ReadonlySet<string> {
		return this._nestedEntityIds
	}

	/**
	 * Returns a map of nested entity temp IDs to their entity types.
	 * Used by BatchPersister to commit and map IDs for nested entities after persist.
	 */
	getNestedEntityTypes(): ReadonlyMap<string, string> {
		return this._nestedEntityTypes
	}

	getNestedEntities(): readonly CollectedNestedEntity[] {
		return [...this._nestedEntities.values()]
	}

	getCollectedHasOneChanges(): readonly CollectedHasOneChange[] {
		return this._hasOneChanges
	}

	getCollectedHasManyChanges(): readonly CollectedHasManyChange[] {
		return this._hasManyChanges
	}

	getCollectedRelationFields(): readonly CollectedRelationField[] {
		return [...this._relationFields.values()]
	}

	getCollectedNestedCreates(): readonly CollectedNestedCreate[] {
		return this._nestedCreates
	}

	/**
	 * Relations of entities created nested that the nested input could not carry: the field
	 * the create is nested through, which Contember leaves out (`…Without<Field>CreateInput`).
	 * They stay pending and go out with the entity's own persist once it has a server id.
	 */
	getDeferredRelationFields(): readonly DeferredRelationField[] {
		return this._deferredRelationFields
	}

	getCollectedNestedUpdates(): readonly CollectedNestedUpdate[] {
		return this._nestedUpdates
	}

	/**
	 * Drops the plans whose sites differ from those the last collection reached, e.g. after an
	 * interceptor vetoed the carrier. Returns whether that collection applied such a plan.
	 */
	dropStaleSharedCreatePlans(): boolean {
		let applied = false
		for (const [key, strategy] of this._sharedCreatePlan) {
			const record = this._createSites.get(key)
			if (record && isPlanCurrent(strategy, record.sites)) continue
			this._sharedCreatePlan.delete(key)
			if (record) applied = true
		}
		return applied
	}

	/** Temp entities the last collection reached at more than one site and that have no plan. */
	getUnplannedSharedCreates(): SharedCreate[] {
		const shared: SharedCreate[] = []
		for (const [key, record] of this._createSites) {
			if (record.sites.length > 1 && !this._sharedCreatePlan.has(key)) shared.push(record)
		}
		return shared
	}

	/**
	 * Plans how each shared temp entity is created once; the next collection applies it.
	 * Returns the entities no strategy covers.
	 */
	planSharedCreates(shared: readonly SharedCreate[], customPrimaryTypes: ReadonlySet<string>): SharedCreate[] {
		const unplannable: SharedCreate[] = []
		for (const entry of shared) {
			const strategy = planSharedCreate(entry, {
				getInverseField: (entityType, fieldName) => this.schemaProvider.getInverseField(entityType, fieldName),
				getRelationType: (entityType, fieldName) => this.schemaProvider.getRelationType(entityType, fieldName),
				isPersistedId,
				conflictsWithOwnRelation: (entityType, entityId, fieldName, ownerId) => {
					const relation = this.store.getRelation(entityType, entityId, fieldName)
					return relation !== undefined && relation.state === 'connected' && relation.currentId !== ownerId
				},
				isCustomPrimaryAllowed: entityType => customPrimaryTypes.has(entityType),
				generateId: () => crypto.randomUUID(),
			})
			if (strategy) this._sharedCreatePlan.set(this.entityKey(entry.entityType, entry.entityId), strategy)
			else unplannable.push(entry)
		}
		return unplannable
	}

	/** Client-chosen primary keys of the planned shared creates. */
	getClientPrimaryKeys(): ReadonlySet<string> {
		const ids = new Set<string>()
		for (const strategy of this._sharedCreatePlan.values()) {
			if (strategy.kind === 'clientId') ids.add(strategy.id)
		}
		return ids
	}

	private recordCreateSite(entityType: string, entityId: string, site: CreateSite): void {
		const key = this.entityKey(entityType, entityId)
		const record = this._createSites.get(key)
		// The same site recurs when its owner is collected both nested and as a standalone create.
		if (!record) this._createSites.set(key, { entityType, entityId, sites: [site] })
		else if (!record.sites.some(existing => isSameSite(existing, site))) record.sites.push(site)
	}

	/** Records the site and returns the plan when this site is not where the entity is created. */
	private visitCreateSite(entityType: string, entityId: string, site: CreateSite): SharedCreateStrategy | undefined {
		this.recordCreateSite(entityType, entityId, site)
		return nonCarrierStrategyFor(this._sharedCreatePlan.get(this.entityKey(entityType, entityId)), site)
	}

	private recordRelationField(
		entityType: string,
		entityId: string,
		fieldName: string,
		relationType: 'hasOne' | 'hasMany',
		targetEntityType: string | undefined,
	): void {
		if (!targetEntityType) return
		const key = `${this.entityKey(entityType, entityId)}:${fieldName}`
		this._relationFields.set(key, { entityType, entityId, fieldName, relationType, targetEntityType })
	}

	private registerNestedEntity(entityType: string, entityId: string): void {
		this._nestedEntityIds.add(entityId)
		this._nestedEntityTypes.set(entityId, entityType)
		this._nestedEntities.set(this.entityKey(entityType, entityId), { entityType, entityId })
	}

	private isExcluded(entityType: string, entityId: string): boolean {
		return this.excludedEntityIds.has(this.entityKey(entityType, entityId)) || this.excludedEntityIds.has(entityId)
	}

	private isVetoed(entityType: string, entityId: string): boolean {
		return this.vetoedEntityIds.has(this.entityKey(entityType, entityId)) || this.vetoedEntityIds.has(entityId)
	}

	/**
	 * Returns relation items (by relation key) whose planned op was not emitted because
	 * the item is vetoed. BatchPersister keeps these pending when it commits relations.
	 */
	getSuppressedRelationItems(): ReadonlyMap<string, ReadonlySet<string>> {
		return this._suppressedRelationItems
	}

	private suppressRelationItem(entityType: string, entityId: string, fieldName: string, itemId: string): void {
		const key = `${entityType}:${entityId}:${fieldName}`
		const items = this._suppressedRelationItems.get(key)
		if (items) {
			items.add(itemId)
		} else {
			this._suppressedRelationItems.set(key, new Set([itemId]))
		}
	}

	// ==================== Main Collection Methods ====================

	/**
	 * Collects all changes for an entity into appropriate mutation format.
	 * Returns the mutation result or null if no changes/entity doesn't exist.
	 */
	collectMutation(
		entityType: string,
		entityId: string,
	): EntityMutationResult | null {
		// Check if entity is scheduled for deletion
		if (this.store.isScheduledForDeletion(entityType, entityId)) {
			// Only delete if it exists on server
			if (this.store.existsOnServer(entityType, entityId)) {
				return {
					type: 'delete',
					entityType,
					entityId,
				}
			}
			return null
		}

		const snapshot = this.store.getEntitySnapshot(entityType, entityId)
		if (!snapshot) {
			return null
		}

		// Check if entity exists on server
		const existsOnServer = this.store.existsOnServer(entityType, entityId)

		if (!existsOnServer) {
			// This is a create
			const createData = this.collectCreateData(entityType, entityId)
			if (createData && Object.keys(createData).length > 0) {
				return {
					type: 'create',
					entityType,
					entityId,
					data: createData,
				}
			}
			return null
		}

		// This is an update
		const updateData = this.collectUpdateData(entityType, entityId)
		if (updateData && Object.keys(updateData).length > 0) {
			return {
				type: 'update',
				entityType,
				entityId,
				data: updateData,
			}
		}

		return null
	}

	/**
	 * Collects all changes for an entity into Contember UpdateDataInput format.
	 * Returns the mutation data or null if no changes.
	 */
	collectUpdateData(
		entityType: string,
		entityId: string,
	): Record<string, unknown> | null {
		return this.collectEntityUpdate(entityType, entityId, undefined)
	}

	/**
	 * `omittedField` is the target-side field of the relation the entity is nested through:
	 * Contember types that nested input without it (`…Without<Field>UpdateInput`). Its changes
	 * stay pending for the target's own persist (or `persistAll`).
	 */
	private collectEntityUpdate(
		entityType: string,
		entityId: string,
		omittedField: string | undefined,
	): Record<string, unknown> | null {
		const snapshot = this.store.getEntitySnapshot(entityType, entityId)
		if (!snapshot) {
			return null
		}

		if (!this.schemaProvider.hasEntity(entityType)) {
			throw new Error(`Entity type '${entityType}' not found in schema`)
		}

		const key = this.entityKey(entityType, entityId)
		if (this._collecting.has(key)) {
			return null
		}
		this._collecting.add(key)
		try {
			const mutation: Record<string, unknown> = {}

			// Collect scalar field changes
			this.collectScalarChanges(entityType, snapshot, mutation)

			// Materialize placeholder-backed creating-state hasOne relations before
			// collecting, so the collection phase can remain a pure read over the
			// store. Embedded data is not materialized here — for existing
			// (server-side) parents, hasMany state is already authoritative.
			this.materializeForUpdate(entityType, entityId)

			// Collect relation changes
			this.collectRelationChanges(entityType, entityId, omittedField, mutation)

			return Object.keys(mutation).length > 0 ? mutation : null
		} finally {
			this._collecting.delete(key)
		}
	}

	/**
	 * Collects data for creating a new entity.
	 * Returns the create data or null if empty.
	 */
	collectCreateData(
		entityType: string,
		entityId: string,
	): Record<string, unknown> | null {
		return this.collectEntityCreate(entityType, entityId, undefined)
	}

	/** `omitted` is the field the create is nested through (as in {@link collectEntityUpdate}) and the entity it is nested in. */
	private collectEntityCreate(
		entityType: string,
		entityId: string,
		omitted: OmittedField | undefined,
	): Record<string, unknown> | null {
		const snapshot = this.store.getEntitySnapshot(entityType, entityId)
		if (!snapshot) {
			return null
		}

		if (!this.schemaProvider.hasEntity(entityType)) {
			throw new Error(`Entity type '${entityType}' not found in schema`)
		}

		const key = this.entityKey(entityType, entityId)
		if (this._collecting.has(key)) {
			return null
		}
		this._collecting.add(key)
		try {
			return this.buildCreateData(entityType, entityId, omitted, snapshot)
		} finally {
			this._collecting.delete(key)
		}
	}

	private buildCreateData(
		entityType: string,
		entityId: string,
		omitted: OmittedField | undefined,
		snapshot: EntitySnapshot,
	): Record<string, unknown> | null {
		const data = snapshot.data as Record<string, unknown>
		const createData: Record<string, unknown> = {}

		// Collect scalar field values
		const scalarFields = this.schemaProvider.getScalarFields(entityType)
		for (const fieldName of scalarFields) {
			if (fieldName === 'id') {
				// Temp ids are server-assigned (and remapped afterwards), so omit them.
				// A client-generated persisted id (e.g. a reference block's stable UUID)
				// is sent so the server uses it as the primary key — keeping the
				// document's referenceId valid across persistence.
				if (isPersistedId(entityId)) {
					createData['id'] = entityId
				}
				continue
			}

			const value = data[fieldName]
			if (value !== undefined && value !== null) {
				createData[fieldName] = value
			}
		}

		// Materialize embedded relation data into store entities,
		// then collect from store for consistent tracking and post-persist ID mapping
		this.materializeForCreate(entityType, entityId)

		// Collect relation values from store
		const relationFields = this.schemaProvider.getRelationFields(entityType)
		for (const fieldName of relationFields) {
			const relationType = this.schemaProvider.getRelationType(entityType, fieldName)
			if (fieldName === omitted?.fieldName) {
				if (relationType === 'hasMany') this.collectOmittedHasMany(entityType, entityId, omitted)
				else this.collectOmittedHasOne(entityType, entityId, omitted)
				continue
			}

			if (relationType === 'hasOne') {
				const relationOp = this.collectHasOneOperation(entityType, entityId, fieldName)
				if (relationOp !== null) {
					createData[fieldName] = relationOp
				}
			} else if (relationType === 'hasMany') {
				const relationOps = this.collectHasManyOperations(entityType, entityId, fieldName)
				if (relationOps !== null && relationOps.length > 0) {
					createData[fieldName] = relationOps
				}
			}
		}

		const strategy = this._sharedCreatePlan.get(this.entityKey(entityType, entityId))
		if (strategy?.kind === 'clientId') {
			createData['id'] = strategy.id
		} else if (strategy?.kind === 'fold') {
			for (const link of strategy.ownerLinks) {
				createData[link.fieldName] = { connect: { id: link.ownerId } }
			}
		}

		return Object.keys(createData).length > 0 ? createData : null
	}

	/**
	 * Collects mutation data for specific fields only.
	 * Returns the mutation data containing only the specified fields.
	 */
	collectFieldsData(
		entityType: string,
		entityId: string,
		fieldNames: readonly string[],
	): Record<string, unknown> | null {
		const snapshot = this.store.getEntitySnapshot(entityType, entityId)
		if (!snapshot) {
			return null
		}

		if (!this.schemaProvider.hasEntity(entityType)) {
			throw new Error(`Entity type '${entityType}' not found in schema`)
		}

		const data = snapshot.data as Record<string, unknown>
		const serverData = snapshot.serverData as Record<string, unknown>
		const result: Record<string, unknown> = {}

		const scalarFields = new Set(this.schemaProvider.getScalarFields(entityType))

		for (const fieldName of fieldNames) {
			if (scalarFields.has(fieldName)) {
				// Scalar field - include if changed
				const currentValue = data[fieldName]
				const serverValue = serverData[fieldName]
				if (!deepEqual(currentValue, serverValue)) {
					result[fieldName] = currentValue
				}
			} else {
				const relationType = this.schemaProvider.getRelationType(entityType, fieldName)
				if (relationType === 'hasOne') {
					const operation = this.collectHasOneOperation(entityType, entityId, fieldName)
					if (operation !== null) {
						result[fieldName] = operation
					}
				} else if (relationType === 'hasMany') {
					const operations = this.collectHasManyOperations(entityType, entityId, fieldName)
					if (operations !== null && operations.length > 0) {
						result[fieldName] = operations
					}
				}
			}
		}

		return Object.keys(result).length > 0 ? result : null
	}

	// ==================== Scalar Changes ====================

	/**
	 * Collects scalar field changes by comparing data to serverData.
	 */
	private collectScalarChanges(
		entityType: string,
		snapshot: EntitySnapshot,
		mutation: Record<string, unknown>,
	): void {
		const data = snapshot.data as Record<string, unknown>
		const serverData = snapshot.serverData as Record<string, unknown>

		const scalarFields = this.schemaProvider.getScalarFields(entityType)
		for (const fieldName of scalarFields) {
			const currentValue = data[fieldName]
			const serverValue = serverData[fieldName]

			if (!deepEqual(currentValue, serverValue)) {
				mutation[fieldName] = currentValue
			}
		}
	}

	// ==================== Relation Changes ====================

	/**
	 * Collects has-one and has-many relation changes.
	 */
	private collectRelationChanges(
		entityType: string,
		entityId: string,
		omittedField: string | undefined,
		mutation: Record<string, unknown>,
	): void {
		const relationFields = this.schemaProvider.getRelationFields(entityType)

		for (const fieldName of relationFields) {
			if (fieldName === omittedField) continue
			const relationType = this.schemaProvider.getRelationType(entityType, fieldName)

			if (relationType === 'hasOne') {
				const operation = this.collectHasOneOperation(entityType, entityId, fieldName)
				if (operation !== null) {
					mutation[fieldName] = operation
				}
			} else if (relationType === 'hasMany') {
				const operations = this.collectHasManyOperations(entityType, entityId, fieldName)
				if (operations !== null && operations.length > 0) {
					mutation[fieldName] = operations
				}
			}
		}
	}

	/**
	 * Collects has-one relation operation.
	 * Returns the operation object or null if no change.
	 */
	private collectHasOneOperation(
		entityType: string,
		entityId: string,
		fieldName: string,
	): Record<string, unknown> | null {
		const relationState = this.store.getRelation(entityType, entityId, fieldName)
		const targetType = this.schemaProvider.getRelationTarget(entityType, fieldName)
		this.recordRelationField(entityType, entityId, fieldName, 'hasOne', targetType)
		if (!relationState) {
			return null
		}

		const { state, serverState, currentId, serverId, placeholderData } = relationState
		const record = (transition: CollectedHasOneChange['transition'], data: Record<string, unknown>): Record<string, unknown> => {
			this._hasOneChanges.push({ entityType, entityId, fieldName, transition })
			return data
		}

		switch (state) {
			case 'connected':
				if (currentId !== serverId) {
					// Check if current entity exists on server
					if (currentId && this.isExistingEntity(currentId)) {
						return record({ operation: 'connect', targetId: currentId }, { connect: { id: currentId } })
					} else if (currentId && isTempId(currentId)) {
						if (targetType && this.isVetoed(targetType, currentId)) {
							this.suppressRelationItem(entityType, entityId, fieldName, currentId)
							return null
						}
						// Temp entity — generate inline create with its collected data
						if (targetType) {
							if (this.isCollecting(targetType, currentId)) {
								this.deferRelationField(entityType, entityId, fieldName)
								return null
							}
							const site: CreateSite = { relationType: 'hasOne', parentEntityType: entityType, parentEntityId: entityId, fieldName }
							const shared = this.visitCreateSite(targetType, currentId, site)
							if (shared?.kind === 'clientId') {
								return record({ operation: 'connect', targetId: currentId }, { connect: { id: shared.id } })
							}
							this.registerNestedEntity(targetType, currentId)
							const createData = this.collectEntityCreate(targetType, currentId, this.omittedFieldOf(entityType, entityId, fieldName))
							this._nestedCreates.push({
								parentEntityType: entityType,
								parentEntityId: entityId,
								fieldName,
								relationType: 'hasOne',
								entityType: targetType,
								entityId: currentId,
								createData: createData ?? {},
								knownServerIds: [],
							})
							return record({ operation: 'create', targetId: currentId }, { create: createData ?? {} })
						}
						return record({ operation: 'create', targetId: currentId }, { create: {} })
					} else if (currentId) {
						return record({ operation: 'connect', targetId: currentId }, { connect: { id: currentId } })
					}
				} else if (currentId && serverId && currentId === serverId) {
					// Skip if entity has its own top-level mutation or was vetoed
					if (targetType && (this.isExcluded(targetType, currentId) || this.isVetoed(targetType, currentId))) {
						return null
					}
					// Same entity - check if we need to update it
					if (targetType) {
						const inverseField = this.schemaProvider.getInverseField(entityType, fieldName)
						const nestedChanges = this.collectEntityUpdate(targetType, currentId, inverseField)
						if (nestedChanges) {
							this._nestedUpdates.push({
								parentEntityType: entityType,
								parentEntityId: entityId,
								fieldName,
								relationType: 'hasOne',
								entityType: targetType,
								entityId: currentId,
								data: nestedChanges,
							})
							return { update: nestedChanges }
						}
					}
				}
				return null

			case 'disconnected':
				// Only emit disconnect if server had a connection
				if (serverState === 'connected' && serverId !== null) {
					return record({ operation: 'disconnect', targetId: serverId }, { disconnect: true })
				}
				return null

			case 'deleted':
				if (serverId !== null) {
					if (targetType && this.isVetoed(targetType, serverId)) {
						this.suppressRelationItem(entityType, entityId, fieldName, serverId)
						return null
					}
				}
				// Delete the related entity
				return serverId === null ? null : record({ operation: 'delete', targetId: serverId }, { delete: true })

			case 'creating':
				// Empty placeholderData is a legitimate no-op (user opened a create
				// form but typed nothing). Non-empty placeholderData reaching this
				// branch is an invariant violation — the materialization pass
				// (materializeForCreate / materializeForUpdate) must run before
				// collection and flip the relation to 'connected' with a tempId.
				// Reaching here means a caller skipped materialization, which
				// would produce a mutation the server accepts but whose returned
				// ID we can't map back (see issue #23).
				if (Object.keys(placeholderData).length === 0) {
					return null
				}
				throw new Error(
					`Invariant: hasOne relation ${entityType}.${fieldName} in 'creating' state ` +
					`with non-empty placeholderData must be materialized before collection`,
				)

			default:
				return null
		}
	}

	/** A create already being collected encloses this site, so it cannot be nested here. */
	private isCollecting(entityType: string, entityId: string): boolean {
		return this._collecting.has(this.entityKey(entityType, entityId))
	}

	/** The field goes out once its entity and the targets have server ids (see {@link getDeferredRelationFields}). */
	private deferRelationField(entityType: string, entityId: string, fieldName: string): void {
		this._deferredRelationFields.push({ entityType, entityId, fieldName })
	}

	private omittedFieldOf(parentType: string, parentId: string, fieldName: string): OmittedField | undefined {
		const inverse = this.schemaProvider.getInverseField(parentType, fieldName)
		return inverse === undefined ? undefined : { fieldName: inverse, parentId }
	}

	/**
	 * The parent the create is nested in joins the list through the nesting, so that addition is
	 * recorded as sent. Anything else pending on the field is deferred.
	 */
	private collectOmittedHasMany(entityType: string, entityId: string, omitted: OmittedField): void {
		const state = this.store.getHasMany(entityType, entityId, omitted.fieldName)
		if (state === undefined) return
		const parentKind = state.plannedAdditions.get(omitted.parentId)
		if (parentKind !== undefined) {
			this._hasManyChanges.push({
				entityType,
				entityId,
				fieldName: omitted.fieldName,
				additions: [{ itemId: omitted.parentId, kind: parentKind }],
				removals: [],
				joinedItemIds: [],
			})
		}
		const pendingCount = state.plannedAdditions.size + state.plannedRemovals.size - (parentKind === undefined ? 0 : 1)
		if (pendingCount > 0) this.deferRelationField(entityType, entityId, omitted.fieldName)
	}

	/**
	 * A has-one back to the parent the create is nested in is made by the nesting, so it is
	 * recorded as sent. Any other target is deferred.
	 */
	private collectOmittedHasOne(entityType: string, entityId: string, omitted: OmittedField): void {
		const { fieldName, parentId } = omitted
		const state = this.store.getRelation(entityType, entityId, fieldName)
		if (state === undefined || state.state !== 'connected' || state.currentId === state.serverId) return
		if (state.currentId === parentId) {
			this._hasOneChanges.push({ entityType, entityId, fieldName, transition: { operation: 'connect', targetId: parentId } })
			return
		}
		this.deferRelationField(entityType, entityId, fieldName)
	}

	/**
	 * Collects has-one relation for create mutation.
	 */
	private collectCreateOneRelation(
		value: unknown,
	): Record<string, unknown> | null {
		if (value === null || value === undefined) {
			return null
		}

		if (typeof value === 'object') {
			const obj = value as Record<string, unknown>
			const id = obj['id'] as string | undefined

			if (id && !isTempId(id) && this.isExistingEntity(id)) {
				// Connect to existing entity
				return { connect: { id } }
			} else if (id && isTempId(id)) {
				// Create new entity (temp ID)
				const createData = { ...obj }
				delete createData['id']
				return { create: this.processNestedData(createData) }
			} else if (!id) {
				// Create new entity (no ID)
				return { create: this.processNestedData(obj) }
			}
		}

		return null
	}

	// ==================== Has-Many Relation Changes ====================

	/**
	 * Collects has-many relation operations.
	 * Uses StoredHasManyState as the single source of truth for all operations.
	 * Returns array of operations or null if no changes.
	 */
	private collectHasManyOperations(
		entityType: string,
		entityId: string,
		fieldName: string,
	): Array<Record<string, unknown>> | null {
		const hasManyState = this.store.getHasMany(entityType, entityId, fieldName)
		const targetType = this.schemaProvider.getRelationTarget(entityType, fieldName)
		this.recordRelationField(entityType, entityId, fieldName, 'hasMany', targetType)
		if (!hasManyState) return null

		const operations: Array<Record<string, unknown>> = []
		const additions: Array<{ itemId: string; kind: 'created' | 'connected' }> = []
		const removals: Array<{ itemId: string; type: 'delete' | 'disconnect' }> = []
		const listCreates: Omit<CollectedNestedCreate, 'knownServerIds'>[] = []
		const connectedIds: string[] = []
		const joinedItemIds: string[] = []

		// Planned removals -> disconnect/delete
		for (const [removedId, removalType] of hasManyState.plannedRemovals) {
			if (removalType === 'delete') {
				if (targetType && this.isVetoed(targetType, removedId)) {
					this.suppressRelationItem(entityType, entityId, fieldName, removedId)
					continue
				}
				const released = targetType ? this.collectDeletesOfDeletedRow(targetType, removedId) : null
				if (released) operations.push({ update: { by: { id: removedId }, data: released }, alias: removedId })
				operations.push({ delete: { id: removedId }, alias: removedId })
				removals.push({ itemId: removedId, type: 'delete' })
			} else {
				operations.push({ disconnect: { id: removedId }, alias: removedId })
				removals.push({ itemId: removedId, type: 'disconnect' })
			}
		}

		// Planned additions -> create (newly created) or connect (existing persisted)
		for (const [additionId, kind] of hasManyState.plannedAdditions) {
			if (kind === 'created') {
				if (targetType && this.isVetoed(targetType, additionId)) {
					this.suppressRelationItem(entityType, entityId, fieldName, additionId)
					continue
				}
				if (!targetType) continue
				if (this.isCollecting(targetType, additionId)) {
					this.deferRelationField(entityType, entityId, fieldName)
					continue
				}
				const site: CreateSite = { relationType: 'hasMany', parentEntityType: entityType, parentEntityId: entityId, fieldName }
				const shared = this.visitCreateSite(targetType, additionId, site)
				if (shared) {
					// Created at another site: a client id connects it here, a fold made it join through its owning side.
					if (shared.kind === 'clientId') {
						operations.push({ connect: { id: shared.id }, alias: additionId })
						connectedIds.push(shared.id)
					} else {
						joinedItemIds.push(additionId)
					}
					additions.push({ itemId: additionId, kind: 'created' })
					continue
				}
				this.registerNestedEntity(targetType, additionId)
				const createData = this.collectEntityCreate(targetType, additionId, this.omittedFieldOf(entityType, entityId, fieldName))
				listCreates.push({
					parentEntityType: entityType,
					parentEntityId: entityId,
					fieldName,
					relationType: 'hasMany',
					entityType: targetType,
					entityId: additionId,
					createData: createData ?? {},
				})
				operations.push({ create: createData ?? {}, alias: additionId })
				additions.push({ itemId: additionId, kind: 'created' })
			} else {
				operations.push({ connect: { id: additionId }, alias: additionId })
				additions.push({ itemId: additionId, kind: 'connected' })
				connectedIds.push(additionId)
			}
		}
		for (const create of listCreates) {
			this._nestedCreates.push({ ...create, knownServerIds: [...hasManyState.serverIds, ...connectedIds] })
		}

		// Server items that aren't removed -> check for updates via entity snapshots
		if (targetType) {
			for (const itemId of hasManyState.serverIds) {
				if (hasManyState.plannedRemovals.has(itemId)) continue
				if (this.isExcluded(targetType, itemId) || this.isVetoed(targetType, itemId)) continue

				const itemSnapshot = this.store.getEntitySnapshot(targetType, itemId)
				if (!itemSnapshot) continue

				const itemData = itemSnapshot.data as Record<string, unknown>
				const itemServerData = itemSnapshot.serverData as Record<string, unknown>

				const changes: Record<string, unknown> = {}
				for (const [key, value] of Object.entries(itemData)) {
					if (key === 'id') continue
					if (!deepEqual(value, itemServerData[key])) {
						changes[key] = value
					}
				}

				if (Object.keys(changes).length > 0) {
					this._nestedUpdates.push({
						parentEntityType: entityType,
						parentEntityId: entityId,
						fieldName,
						relationType: 'hasMany',
						entityType: targetType,
						entityId: itemId,
						data: changes,
					})
					operations.push({
						update: {
							by: { id: itemId },
							data: changes,
						},
						alias: itemId,
					})
				}
			}
		}

		if (additions.length > 0 || removals.length > 0) {
			this._hasManyChanges.push({ entityType, entityId, fieldName, additions, removals, joinedItemIds })
		}
		return operations.length > 0 ? operations : null
	}

	/**
	 * Has-one deletes recorded on a row that goes out as a nested `delete`. That op carries no
	 * data and deleting the row leaves its has-one targets in place, so they are sent as an
	 * `update` of the row placed before its `delete` (Contember runs list ops in order).
	 */
	private collectDeletesOfDeletedRow(entityType: string, entityId: string): Record<string, unknown> | null {
		const data: Record<string, unknown> = {}
		for (const fieldName of this.schemaProvider.getRelationFields(entityType)) {
			if (this.schemaProvider.getRelationType(entityType, fieldName) !== 'hasOne') continue
			if (this.store.getRelation(entityType, entityId, fieldName)?.state !== 'deleted') continue
			const operation = this.collectHasOneOperation(entityType, entityId, fieldName)
			if (operation !== null) data[fieldName] = operation
		}
		return Object.keys(data).length > 0 ? data : null
	}

	/**
	 * Collects has-many relations for create mutation.
	 */
	private collectCreateManyRelation(
		value: unknown,
	): Array<Record<string, unknown>> | null {
		if (!Array.isArray(value)) return null

		const operations: Array<Record<string, unknown>> = []

		for (const item of value) {
			if (typeof item !== 'object' || item === null) continue

			const obj = item as Record<string, unknown>
			const id = obj['id'] as string | undefined

			if (id && !isTempId(id) && this.isExistingEntity(id)) {
				// Connect to existing entity
				operations.push({ connect: { id }, alias: id })
			} else {
				// Create new entity
				const createData = { ...obj }
				delete createData['id']
				if (Object.keys(createData).length > 0) {
					operations.push({ create: this.processNestedData(createData), alias: id })
				}
			}
		}

		return operations.length > 0 ? operations : null
	}

	// ==================== Helper Methods ====================

	/**
	 * Processes nested data to handle relation objects.
	 * Converts nested objects with 'id' to connect operations.
	 */
	private processNestedData(data: Record<string, unknown>): Record<string, unknown> {
		const result: Record<string, unknown> = {}

		for (const [key, value] of Object.entries(data)) {
			if (value === null || value === undefined) {
				result[key] = value
				continue
			}

			if (Array.isArray(value)) {
				// Has-many: convert each item
				result[key] = value.map(item => {
					if (typeof item === 'object' && item !== null) {
						const itemObj = item as Record<string, unknown>
						if (itemObj['id'] && !isTempId(String(itemObj['id']))) {
							// Existing item - connect
							return { connect: { id: itemObj['id'] } }
						} else {
							// New item - create
							const createData = { ...itemObj }
							delete createData['id']
							return { create: this.processNestedData(createData) }
						}
					}
					return item
				})
			} else if (typeof value === 'object') {
				const obj = value as Record<string, unknown>
				if (obj['id'] && !isTempId(String(obj['id']))) {
					// Has-one with existing entity - connect
					result[key] = { connect: { id: obj['id'] } }
				} else if (obj['id'] && isTempId(String(obj['id']))) {
					// Has-one with temp entity - create
					const createData = { ...obj }
					delete createData['id']
					result[key] = { create: this.processNestedData(createData) }
				} else {
					// Regular nested object
					result[key] = value
				}
			} else {
				result[key] = value
			}
		}

		return result
	}

	/**
	 * Checks if an entity ID represents an existing entity (persisted, not temp or placeholder).
	 */
	private isExistingEntity(id: string): boolean {
		return isPersistedId(id)
	}

	// ==================== Materialization ====================

	/**
	 * Materializes all relation state into trackable store entities on the
	 * create path: placeholder-backed 'creating' hasOne relations AND embedded
	 * inline objects/arrays in the snapshot data. After this pass, the
	 * collection phase is a pure read over the store.
	 *
	 * Called recursively for every newly materialized temp entity (both from
	 * placeholder and embedded paths), since a newly-created entity can itself
	 * carry further embedded or placeholder data.
	 */
	private materializeForCreate(entityType: string, entityId: string): void {
		if (!this.schemaProvider.hasEntity(entityType)) return

		const snapshot = this.store.getEntitySnapshot(entityType, entityId)
		if (!snapshot) return

		const data = snapshot.data as Record<string, unknown>
		const relationFields = this.schemaProvider.getRelationFields(entityType)

		for (const fieldName of relationFields) {
			const relationType = this.schemaProvider.getRelationType(entityType, fieldName)

			if (relationType === 'hasOne') {
				if (this.materializePlaceholderHasOne(entityType, entityId, fieldName)) continue

				const value = data[fieldName]
				if (value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value)) {
					this.materializeEmbeddedHasOne(entityType, entityId, fieldName, value as Record<string, unknown>)
				}
			} else if (relationType === 'hasMany') {
				const value = data[fieldName]
				if (Array.isArray(value) && value.length > 0) {
					this.materializeEmbeddedHasMany(entityType, entityId, fieldName, value)
				}
			}
		}
	}

	/**
	 * Materializes placeholder-backed 'creating' hasOne relations only. Safe
	 * to call on existing (server-side) entities — never touches hasMany state
	 * or embedded snapshot data, because for an already-persisted parent the
	 * store-level hasMany/connected state is already authoritative.
	 *
	 * Newly created temp entities below still go through the full create-path
	 * materialization, since they have no server state yet.
	 */
	private materializeForUpdate(entityType: string, entityId: string): void {
		if (!this.schemaProvider.hasEntity(entityType)) return

		for (const fieldName of this.schemaProvider.getRelationFields(entityType)) {
			if (this.schemaProvider.getRelationType(entityType, fieldName) !== 'hasOne') continue
			this.materializePlaceholderHasOne(entityType, entityId, fieldName)
		}
	}

	/**
	 * Materializes a hasOne relation in the 'creating' state with non-empty
	 * placeholderData (PlaceholderHandle pattern). Creates a real store entity
	 * from the placeholder data and flips the relation to 'connected' with a
	 * temp ID, so subsequent collection goes through the standard
	 * tempId-inline-create branch and post-persist ID mapping works.
	 *
	 * Returns true if materialization happened (caller should skip embedded
	 * processing for this field).
	 */
	private materializePlaceholderHasOne(
		entityType: string,
		entityId: string,
		fieldName: string,
	): boolean {
		const relation = this.store.getRelation(entityType, entityId, fieldName)
		if (!relation || relation.state !== 'creating') return false
		if (Object.keys(relation.placeholderData).length === 0) return false

		const targetType = this.schemaProvider.getRelationTarget(entityType, fieldName)
		if (!targetType) return false

		const tempId = this.store.createEntity(targetType, relation.placeholderData)
		this.store.setRelation(entityType, entityId, fieldName, {
			currentId: tempId,
			state: 'connected',
			placeholderData: {},
		})

		// Newly created temp entity — walk its embedded/placeholder data too.
		this.materializeForCreate(targetType, tempId)
		return true
	}

	/**
	 * Materializes an embedded hasMany array into store entities.
	 * Skips if the hasMany state already has store-managed entities.
	 */
	private materializeEmbeddedHasMany(
		entityType: string,
		entityId: string,
		fieldName: string,
		items: unknown[],
	): void {
		const targetType = this.schemaProvider.getRelationTarget(entityType, fieldName)
		if (!targetType) return

		// Skip if store already has managed entities for this relation
		const existing = this.store.getHasMany(entityType, entityId, fieldName)
		if (existing && existing.plannedAdditions.size > 0) {
			return
		}

		this.store.getOrCreateHasMany(entityType, entityId, fieldName, [])

		for (const item of items) {
			if (typeof item !== 'object' || item === null) continue
			const obj = item as Record<string, unknown>
			const id = obj['id'] as string | undefined

			if (id && !isTempId(id) && isPersistedId(id)) {
				// Existing entity — add as a planned connection (not created)
				this.store.connectExistingToHasMany(entityType, entityId, fieldName, id)
				continue
			}

			// Create store entity from embedded data
			const entityData = { ...obj }
			delete entityData['id']
			const tempId = this.store.createEntity(targetType, entityData)
			this.store.addToHasMany(entityType, entityId, fieldName, tempId)

			// Recursively materialize nested relations in the new entity
			this.materializeForCreate(targetType, tempId)
		}

		// Clear embedded array from parent snapshot
		this.clearEmbeddedField(entityType, entityId, fieldName, [])
	}

	/**
	 * Materializes an embedded hasOne object into a store entity and relation.
	 * Skips if a relation already exists in the store for this field.
	 */
	private materializeEmbeddedHasOne(
		entityType: string,
		entityId: string,
		fieldName: string,
		obj: Record<string, unknown>,
	): void {
		// Skip if relation already exists in store
		const existingRelation = this.store.getRelation(entityType, entityId, fieldName)
		if (existingRelation) return

		const targetType = this.schemaProvider.getRelationTarget(entityType, fieldName)
		if (!targetType) return

		const id = obj['id'] as string | undefined

		if (id && !isTempId(id) && isPersistedId(id)) {
			// Existing entity — create a connect relation
			this.store.getOrCreateRelation(entityType, entityId, fieldName, {
				currentId: id,
				serverId: null,
				state: 'connected',
				serverState: 'disconnected',
				placeholderData: {},
			})
		} else {
			// New entity — create store entity and connect
			const entityData = { ...obj }
			delete entityData['id']
			const tempId = this.store.createEntity(targetType, entityData)

			this.store.getOrCreateRelation(entityType, entityId, fieldName, {
				currentId: tempId,
				serverId: null,
				state: 'connected',
				serverState: 'disconnected',
				placeholderData: {},
			})

			// Recursively materialize nested relations
			this.materializeForCreate(targetType, tempId)
		}

		// Clear embedded data from parent snapshot
		this.clearEmbeddedField(entityType, entityId, fieldName, null)
	}

	/**
	 * Clears an embedded field value from an entity's snapshot data.
	 */
	private clearEmbeddedField(
		entityType: string,
		entityId: string,
		fieldName: string,
		emptyValue: unknown,
	): void {
		const snapshot = this.store.getEntitySnapshot(entityType, entityId)
		if (!snapshot) return

		const data = { ...(snapshot.data as Record<string, unknown>) }
		data[fieldName] = emptyValue
		this.store.setEntityData(entityType, entityId, data, false)
	}
}

import type { EntitySnapshot, LoadStatus } from './snapshots.js'
import { createEntitySnapshot } from './snapshots.js'
import type { FieldError, FieldErrorFilter } from '../errors/types.js'
import type { SelectionMeta } from '../selection/types.js'
import { SubscriptionManager, type SnapshotVersionBumper, type SynchronousResult } from './SubscriptionManager.js'
import { ErrorStore } from './ErrorStore.js'
import {
	RelationStore,
	type HasManyRelationProjection,
	type HasManyRemovalType,
	type HasManyViewMembership,
	type HasManyViewProjection,
	type RelationReconciliationResult,
	type SentHasManyDelta,
	type SentHasOneTransition,
	type StoredHasManyState,
	type StoredRelationState,
} from './RelationStore.js'
import { EntityMetaStore, type EntityMeta } from './EntityMetaStore.js'
import { TouchedStore } from './TouchedStore.js'
import { generateTempId } from './entityId.js'
import { DirtyTracker } from './DirtyTracker.js'
import { EntitySnapshotStore } from './EntitySnapshotStore.js'
import { RootRegistry } from './RootRegistry.js'
import { normalizeServerRead, type ServerReadHasMany, type ServerReadOptions, type ServerReadSchema } from './serverRead.js'
import { ReachabilityAnalyzer } from './ReachabilityAnalyzer.js'
import { RekeyOrchestrator } from './RekeyOrchestrator.js'
import type { RekeyContext, Rekeyable } from './RekeyOrchestrator.js'
import type {
	UndoJournal,
	JournalTarget,
	JournalCellImage,
	EntityCellImage,
	RelationCellImage,
	HasManyCellImage,
	EditableWriteCounters,
} from '../undo/UndoJournal.js'

export type {
	HasManyAdditionKind,
	HasManyRelationProjection,
	HasManyRemovalType,
	HasManyView,
	HasManyViewMembership,
	HasManyViewProjection,
	PlannedHasManyAddition,
	RelationReconciliationResult,
	SentHasManyAddition,
	SentHasManyDelta,
	SentHasManyRemoval,
	SentHasOneTransition,
	StoredHasManyState,
	StoredRelationState,
} from './RelationStore.js'
export type { EntityMeta } from './EntityMetaStore.js'
export { isTempId, isPlaceholderId, isPersistedId, generatePlaceholderId } from './entityId.js'

type Subscriber = () => void

/**
 * SnapshotStore manages immutable snapshots for React integration.
 *
 * Key design principles:
 * - All data is stored as immutable, frozen objects
 * - Changes create new snapshot instances (new references)
 * - Provides subscribe/getSnapshot interface for useSyncExternalStore
 * - Entity-level subscriptions for fine-grained reactivity
 *
 * Composed of:
 * - EntitySnapshotStore — entity snapshot CRUD
 * - SubscriptionManager — subscription tracking and notification
 * - ErrorStore — field/entity/relation error tracking
 * - RelationStore — has-one / has-many relation state management
 * - EntityMetaStore — entity metadata, load state, persisting, temp ID mapping
 * - TouchedStore — field touched state tracking
 */
export class SnapshotStore implements SnapshotVersionBumper, JournalTarget {
	private readonly entitySnapshots = new EntitySnapshotStore()
	private readonly subscriptions = new SubscriptionManager()
	private readonly errors = new ErrorStore()
	private readonly relations = new RelationStore()
	private readonly meta = new EntityMetaStore()
	private readonly touched = new TouchedStore()
	private readonly roots = new RootRegistry()
	private readonly reachability: ReachabilityAnalyzer
	private readonly dirtyTracker: DirtyTracker
	private readonly rekeyOrchestrator: RekeyOrchestrator

	/** The `totalCount` the last read of a has-many view carried, keyed by {@link hasManyViewKey}. */
	private readonly hasManyTotalCounts = new Map<string, number>()

	/**
	 * Optional write-journal. When set (by an attached UndoManager), mutating
	 * methods record editable-layer pre-images of the cells they touch so a gesture
	 * can be undone. Null ⇒ no undo tracking and the transaction helpers are no-ops.
	 */
	private journal: UndoJournal | null = null

	constructor() {
		this.reachability = new ReachabilityAnalyzer(this.entitySnapshots, this.meta, this.relations, this.roots)
		this.dirtyTracker = new DirtyTracker(this.entitySnapshots, this.meta, this.relations, this.reachability)
		// Parent re-render propagation is derived from the relation store's live
		// edges — the single source of truth for relation membership — rather than
		// a separate parent-child registry.
		this.subscriptions.setParentKeyLookup(this.relations)
		// The participants are visited in this exact order on every rekey — see the
		// ordering contract in RekeyOrchestrator.rekey(). The has-many total counts live
		// on this store, so they join as a small inline adapter.
		this.rekeyOrchestrator = new RekeyOrchestrator([
			this.roots,
			this.entitySnapshots,
			this.meta,
			this.subscriptions,
			this.relations,
			this.errors,
			this.touched,
			{ rekey: ctx => this.rekeyHasManyTotalCounts(ctx.oldKeyPrefix, ctx.newKeyPrefix) },
		])
	}

	// ==================== Undo Journal ====================

	/**
	 * Attaches (or detaches) the write-journal. Called by UndoManager when it is
	 * wired to a dispatcher.
	 */
	setJournal(journal: UndoJournal | null): void {
		this.journal = journal
	}

	clearJournal(journal: UndoJournal): void {
		if (this.journal === journal) {
			this.journal = null
		}
	}

	private recordExistingEntity(key: string): void {
		if (this.entitySnapshots.has(key)) {
			this.journal?.recordEntity(key)
		}
	}

	/**
	 * Aggregates the sub-stores' editable-layer write counters into the three
	 * journal kinds. The "entity" kind fuses snapshot + meta + roots — the cells a
	 * single {@link recordEntity} pre-image captures together. Read by the journal's
	 * write-guard at each transaction boundary; a few integer adds, hot-path cheap.
	 */
	getEditableWriteCounters(): EditableWriteCounters {
		return {
			entity: this.entitySnapshots.getEditableWriteVersion()
				+ this.meta.getEditableWriteVersion()
				+ this.roots.getEditableWriteVersion(),
			relation: this.relations.getEditableHasOneWriteVersion(),
			hasMany: this.relations.getEditableHasManyWriteVersion(),
		}
	}

	/**
	 * Opens a journal transaction (re-entrant). All primary-store writes until the
	 * matching {@link commitTransaction} are captured as ONE undoable gesture.
	 */
	beginTransaction(): void {
		this.journal?.begin()
	}

	commitTransaction(): void {
		this.journal?.commit()
	}

	/**
	 * Runs a gesture as a single undoable transaction. Used by handle operations
	 * (e.g. list add / has-one create) that write to the store outside the
	 * dispatcher, so their pre-create writes join the same undo entry.
	 */
	transaction<T>(fn: () => T): T {
		this.beginTransaction()
		try {
			return fn()
		} finally {
			this.commitTransaction()
		}
	}

	/** Coalesces synchronous notifications, even on failure, without changing undo boundaries. */
	batchNotifications<T>(fn: () => SynchronousResult<T>): T {
		return this.subscriptions.batchNotifications(fn)
	}

	// ==================== Key Generation ====================

	private getEntityKey(entityType: string, id: string): string {
		return this.rekeyOrchestrator.resolveKey(entityType, id)
	}

	private getRelationKey(parentType: string, parentId: string, fieldName: string): string {
		const resolvedParentId = this.resolveEntityId(parentType, parentId)
		return `${parentType}:${resolvedParentId}:${fieldName}`
	}

	/**
	 * Resolves an ID to its persisted ID if it has been rekeyed.
	 */
	resolveEntityId(entityType: string, id: string): string {
		return this.rekeyOrchestrator.resolveId(entityType, id)
	}

	/** Identity caches only need reconciliation when redirects change, including on clear. */
	getRekeyVersion(): number {
		return this.rekeyOrchestrator.getMutationVersion()
	}

	/** Attaches identity-keyed state to the store's single rekey fan-out. */
	attachRekeyParticipant(participant: Rekeyable): void {
		this.rekeyOrchestrator.registerParticipant(participant)
	}

	// ==================== SnapshotVersionBumper ====================

	bumpEntitySnapshotVersion(key: string): void {
		this.entitySnapshots.bumpVersion(key)
	}

	// ==================== Notification Helpers ====================

	private notifyEntitySubscribers(key: string): void {
		this.subscriptions.notifyEntitySubscribers(key, this)
	}

	private notifyRelationSubscribers(relationKey: string): void {
		const parts = relationKey.split(':')
		if (parts.length >= 2) {
			const entityKey = `${parts[0]}:${parts[1]}`
			this.subscriptions.notifyRelationSubscribers(relationKey, entityKey, this)
		}
	}

	// ==================== Has-Many Total Counts ====================

	/** The `totalCount` the last server read of this has-many view carried, if it asked for one. */
	getHasManyTotalCount(parentType: string, parentId: string, fieldName: string, alias?: string): number | undefined {
		return this.hasManyTotalCounts.get(hasManyViewKey(this.getRelationKey(parentType, parentId, fieldName), alias ?? fieldName))
	}

	private removeHasManyTotalCounts(keyPrefix: string): void {
		for (const key of this.hasManyTotalCounts.keys()) {
			if (key.startsWith(keyPrefix)) this.hasManyTotalCounts.delete(key)
		}
	}

	private rekeyHasManyTotalCounts(oldPrefix: string, newPrefix: string): void {
		for (const [key, value] of [...this.hasManyTotalCounts]) {
			if (!key.startsWith(oldPrefix)) continue
			this.hasManyTotalCounts.delete(key)
			this.hasManyTotalCounts.set(newPrefix + key.slice(oldPrefix.length), value)
		}
	}

	// ==================== Entity Snapshots ====================

	getEntitySnapshot<T extends object>(entityType: string, id: string): EntitySnapshot<T> | undefined {
		const key = this.getEntityKey(entityType, id)
		return this.entitySnapshots.get(key) as EntitySnapshot<T> | undefined
	}

	hasEntity(entityType: string, id: string): boolean {
		const key = this.getEntityKey(entityType, id)
		return this.entitySnapshots.has(key)
	}

	setEntityData<T extends object>(
		entityType: string,
		id: string,
		data: T,
		isServerData: boolean = false,
	): EntitySnapshot<T> {
		const key = this.getEntityKey(entityType, id)
		// Server loads are not user gestures; only journal local data sets (incl. the
		// initial write of a freshly created entity, which captures an absent pre-image).
		if (!isServerData) this.journal?.recordEntity(key)
		// The caller may still hold a rekeyed temp id; the snapshot must carry the live one.
		const newSnapshot = this.entitySnapshots.setData(key, this.resolveEntityId(entityType, id), entityType, data, isServerData)

		if (isServerData) {
			this.meta.setExistsOnServer(key, true)
		}

		this.notifyEntitySubscribers(key)

		return newSnapshot as EntitySnapshot<T>
	}

	/**
	 * Writes a server read: each entity's own columns into its snapshot, each
	 * relation only as a reference in the relation store (issue #170). Two reads of
	 * one entity therefore merge field by field, whichever sub-selection each had.
	 * Local dirty edits survive, as in {@link refreshServerData}.
	 *
	 * Every relation is written before the first notification: a notification walks
	 * parents through the relation edges, and the batch shares that walk only while
	 * the edges do not change, so interleaving writes and notifications makes a read
	 * whose rows share a parent quadratic.
	 */
	writeServerRead(
		entityType: string,
		data: Record<string, unknown> | readonly Record<string, unknown>[],
		schema: ServerReadSchema,
		options?: ServerReadOptions,
	): void {
		const read = normalizeServerRead(entityType, data, schema, options)
		this.batchNotifications(() => {
			const changedRelations = new Set<string>()
			for (const relation of read.hasOne) {
				const key = this.getRelationKey(relation.parentType, relation.parentId, relation.fieldName)
				if (this.relations.refreshServerRelation(key, relation.targetId)) changedRelations.add(key)
			}
			for (const relation of read.hasMany) {
				const key = this.getRelationKey(relation.parentType, relation.parentId, relation.fieldName)
				if (this.writeServerHasMany(key, relation)) changedRelations.add(key)
			}
			for (const key of changedRelations) this.notifyRelationSubscribers(key)
			for (const entity of read.entities) {
				this.refreshServerData(entity.entityType, entity.id, entity.columns)
			}
		})
	}

	/** A read without a total count keeps the one an earlier read of the same view carried. */
	private writeServerHasMany(key: string, relation: ServerReadHasMany): boolean {
		if (relation.membership !== undefined) {
			this.relations.declareHasManyViewMembership(relation.parentType, relation.fieldName, relation.alias, relation.membership)
		}
		const changed = this.relations.getOrCreateHasMany(key, relation.alias, [...relation.ids])
		const viewKey = hasManyViewKey(key, relation.alias)
		if (relation.totalCount === undefined || this.hasManyTotalCounts.get(viewKey) === relation.totalCount) return changed
		this.hasManyTotalCounts.set(viewKey, relation.totalCount)
		return true
	}

	/**
	 * Refreshes server data from a revalidation read while preserving the user's
	 * local dirty edits. See {@link EntitySnapshotStore.refreshServerData}.
	 */
	refreshServerData<T extends object>(
		entityType: string,
		id: string,
		data: T,
	): EntitySnapshot<T> {
		const key = this.getEntityKey(entityType, id)
		const newSnapshot = this.entitySnapshots.refreshServerData(key, this.resolveEntityId(entityType, id), entityType, data)
		this.meta.setExistsOnServer(key, true)
		this.notifyEntitySubscribers(key)
		return newSnapshot as EntitySnapshot<T>
	}

	updateEntityFields<T extends object>(
		entityType: string,
		id: string,
		updates: Partial<T>,
	): EntitySnapshot<T> | undefined {
		const key = this.getEntityKey(entityType, id)
		this.recordExistingEntity(key)
		const result = this.entitySnapshots.updateFields<T>(key, updates)
		if (result) {
			this.notifyEntitySubscribers(key)
		}
		return result
	}

	setFieldValue(
		entityType: string,
		id: string,
		fieldPath: string[],
		value: unknown,
	): void {
		const key = this.getEntityKey(entityType, id)
		this.recordExistingEntity(key)
		if (this.entitySnapshots.setFieldValue(key, fieldPath, value)) {
			this.notifyEntitySubscribers(key)
		}
	}

	commitEntity(entityType: string, id: string): void {
		const key = this.getEntityKey(entityType, id)
		this.entitySnapshots.commit(key)
		this.notifyEntitySubscribers(key)
	}

	resetEntity(entityType: string, id: string): void {
		const key = this.getEntityKey(entityType, id)
		this.recordExistingEntity(key)
		this.entitySnapshots.reset(key)
		this.notifyEntitySubscribers(key)
	}

	/**
	 * Removes a single entity and all of its own per-entity state (snapshot,
	 * metadata, root registration, errors, touched state, propagation tracking,
	 * and owned relation state).
	 *
	 * This does NOT cascade into descendants, and it does NOT strip inbound edges
	 * (other entities' has-many membership / has-one currentId that point AT the
	 * removed id). Callers must therefore only remove an entity that is unreachable
	 * — i.e. no live parent relation references it — so the graph cannot dangle. The
	 * lazy {@link sweepUnreachableCreated} guarantees this by construction; the React
	 * unmount cleanup routes through it (via {@link unregisterRootEntity} + a sweep)
	 * rather than calling removeEntity on a possibly-referenced id.
	 */
	removeEntity(entityType: string, id: string): void {
		const key = this.getEntityKey(entityType, id)
		const keyPrefix = `${key}:`

		this.entitySnapshots.remove(key)
		this.meta.remove(key)
		this.roots.unregister(key)
		this.errors.clearAllErrors(key, keyPrefix)
		this.touched.clearForEntity(keyPrefix)
		this.removeHasManyTotalCounts(keyPrefix)
		this.relations.removeOwnedRelations(keyPrefix)

		this.notifyEntitySubscribers(key)
	}

	/**
	 * Whether an entity (looked up by id alone) exists in the store and has never
	 * been persisted to the server. Used to decide relation-state semantics when a
	 * has-one target is deleted — deleting a never-persisted target reverts the
	 * relation to 'disconnected' rather than 'deleted', since there is no server
	 * row to delete.
	 */
	isNeverPersisted(entityId: string): boolean {
		const key = this.entitySnapshots.keyForId(entityId)
		if (!key) return false
		return !this.meta.existsOnServer(key)
	}

	// ==================== Load State (delegated to EntityMetaStore) ====================

	getLoadState(entityType: string, id: string): { status: LoadStatus; error?: FieldError } | undefined {
		const key = this.getEntityKey(entityType, id)
		return this.meta.getLoadState(key)
	}

	setLoadState(entityType: string, id: string, status: LoadStatus, error?: FieldError): void {
		const key = this.getEntityKey(entityType, id)
		this.meta.setLoadState(key, status, error)
		this.notifyEntitySubscribers(key)
	}

	// ==================== Entity Meta (delegated to EntityMetaStore) ====================

	getEntityMeta(entityType: string, id: string): EntityMeta | undefined {
		const key = this.getEntityKey(entityType, id)
		return this.meta.getEntityMeta(key)
	}

	setExistsOnServer(entityType: string, id: string, existsOnServer: boolean): void {
		const key = this.getEntityKey(entityType, id)
		this.meta.setExistsOnServer(key, existsOnServer)
		this.notifyEntitySubscribers(key)
	}

	existsOnServer(entityType: string, id: string): boolean {
		const key = this.getEntityKey(entityType, id)
		return this.meta.existsOnServer(key)
	}

	scheduleForDeletion(entityType: string, id: string): void {
		const key = this.getEntityKey(entityType, id)
		this.recordExistingEntity(key)
		this.meta.scheduleForDeletion(key)
		this.notifyEntitySubscribers(key)
	}

	unscheduleForDeletion(entityType: string, id: string): void {
		const key = this.getEntityKey(entityType, id)
		this.recordExistingEntity(key)
		this.meta.unscheduleForDeletion(key)
		this.notifyEntitySubscribers(key)
	}

	isScheduledForDeletion(entityType: string, id: string): boolean {
		const key = this.getEntityKey(entityType, id)
		return this.meta.isScheduledForDeletion(key)
	}

	// ==================== Create Mode (Temp ID Management) ====================

	createEntity(entityType: string, initialData?: Record<string, unknown>): string {
		// Honour a caller-provided id (e.g. a client-generated UUID used as a stable
		// primary key). Otherwise mint a temp id that is remapped to the server-assigned
		// id after persist.
		const id = (initialData?.['id'] as string | undefined) ?? generateTempId()
		const data = { ...initialData, id }

		this.setEntityData(entityType, id, data, false)

		// A freshly created entity is pending-persist by default — a root for
		// reachability-based create detection. It stops being a root the moment a
		// relation anchors it as a child (see registerParentChild). A top-level
		// create (<Entity create>, useEntityList add) is never anchored, so it stays
		// a root and is reported as a `create`.
		//
		// Registered after the snapshot exists (the reachability seed skips a root
		// without one) but BEFORE the notifying setExistsOnServer, so the last
		// notification of the create already carries it — a subscriber reading
		// getAllDirtyEntities() would otherwise miss the new create entirely.
		this.roots.register(this.getEntityKey(entityType, id))

		this.setExistsOnServer(entityType, id, false)

		return id
	}

	/**
	 * Unregisters a top-level root WITHOUT removing its snapshot. Called by the React
	 * unmount cleanup (a `<Entity create>` form / `useEntityList` draft) before a
	 * {@link sweepUnreachableCreated} pass: dropping the root lets the sweep reclaim a
	 * truly-orphaned create, while a create still anchored by another live relation
	 * stays reachable and survives. (Un-rooting also happens implicitly via
	 * {@link registerParentChild} and the rekey in {@link mapTempIdToPersistedId}.)
	 */
	unregisterRootEntity(entityType: string, id: string): void {
		this.roots.unregister(this.getEntityKey(entityType, id))
	}

	mapTempIdToPersistedId(entityType: string, tempId: string, persistedId: string): void {
		// The orchestrator owns the temp→persisted redirect and drives the rekey
		// fan-out across every sub-store in its documented order.
		this.rekeyOrchestrator.rekey(entityType, tempId, persistedId)

		// Keep the undo journal aligned: rewrite stored keys + embedded id references
		// in every entry, and seal the now-persisted create so undo can't delete it.
		const ctx: RekeyContext = {
			oldKey: `${entityType}:${tempId}`,
			newKey: `${entityType}:${persistedId}`,
			oldKeyPrefix: `${entityType}:${tempId}:`,
			newKeyPrefix: `${entityType}:${persistedId}:`,
			oldId: tempId,
			newId: persistedId,
		}
		this.journal?.rekey(ctx)

		// Notify on the NEW key so React picks up the change.
		this.notifyEntitySubscribers(`${entityType}:${persistedId}`)
	}

	/** The persisted id for an entity, or null while the server has not confirmed it. */
	getPersistedId(entityType: string, id: string): string | null {
		if (this.isUnconfirmedCreate(entityType, id)) return null
		return this.rekeyOrchestrator.getPersistedId(entityType, id)
	}

	/** Whether an entity has not been persisted yet, whatever shape its id has. */
	isNewEntity(entityType: string, id: string): boolean {
		return this.isUnconfirmedCreate(entityType, id) || this.rekeyOrchestrator.isNewEntity(entityType, id)
	}

	/**
	 * A local entity the server does not know: the same rule persistence uses to emit a
	 * `create`, so a caller-provided id (a client UUID) is new until the create succeeds.
	 */
	private isUnconfirmedCreate(entityType: string, id: string): boolean {
		const key = this.getEntityKey(entityType, id)
		return this.entitySnapshots.has(key) && !this.meta.existsOnServer(key)
	}

	// ==================== Has-Many State (delegated to RelationStore) ====================

	/**
	 * Declares what a view read under {@link alias} can leave out, so the store can tell
	 * a filtered view from one that merely orders or renames. Only the caller that
	 * selected the relation knows the params; the alias is a hash of them.
	 */
	declareHasManyViewMembership(
		entityType: string,
		fieldName: string,
		alias: string,
		membership: HasManyViewMembership,
	): void {
		this.relations.declareHasManyViewMembership(entityType, fieldName, alias, membership)
	}

	/**
	 * Materializes the relation and one args-view of it, refreshing that view's
	 * server baseline when one is supplied.
	 *
	 * `alias` addresses a VIEW inside the relation state, never a key of its own:
	 * the state is always keyed by the schema field name, so everything that names
	 * the relation the way the schema and the server do finds it.
	 */
	getOrCreateHasMany(
		parentType: string,
		parentId: string,
		fieldName: string,
		serverIds?: string[],
		alias?: string,
	): void {
		const key = this.getRelationKey(parentType, parentId, fieldName)
		this.relations.getOrCreateHasMany(key, alias ?? fieldName, serverIds)
	}

	/** Whether this view of the has-many was read or edited, as opposed to never touched. */
	hasHasManyView(parentType: string, parentId: string, fieldName: string, alias?: string): boolean {
		return this.relations.hasHasManyView(this.getRelationKey(parentType, parentId, fieldName), alias ?? fieldName)
	}

	/** The relation as persistence and dirty tracking see it — server baseline unioned across views. */
	getHasMany(
		parentType: string,
		parentId: string,
		fieldName: string,
	): HasManyRelationProjection | undefined {
		const key = this.getRelationKey(parentType, parentId, fieldName)
		return this.relations.getHasManyRelation(key)
	}

	/** Whether the relation carries writes the next persist would send. */
	hasPendingHasManyWrites(parentType: string, parentId: string, fieldName: string): boolean {
		return this.relations.hasPendingHasManyWrites(this.getRelationKey(parentType, parentId, fieldName))
	}

	/** Whether one view carries an order its user arranged rather than the default one. */
	hasExplicitHasManyOrder(
		parentType: string,
		parentId: string,
		fieldName: string,
		alias?: string,
	): boolean {
		const key = this.getRelationKey(parentType, parentId, fieldName)
		return this.relations.hasExplicitHasManyOrder(key, alias ?? fieldName)
	}

	/** The relation as ONE mounted has-many handle sees it. */
	getHasManyView(
		parentType: string,
		parentId: string,
		fieldName: string,
		alias?: string,
	): HasManyViewProjection {
		const key = this.getRelationKey(parentType, parentId, fieldName)
		return this.relations.getHasManyView(key, alias ?? fieldName)
	}

	setHasManyServerIds(
		parentType: string,
		parentId: string,
		fieldName: string,
		serverIds: string[],
		alias?: string,
	): void {
		const key = this.getRelationKey(parentType, parentId, fieldName)
		this.relations.setHasManyServerIds(key, alias ?? fieldName, serverIds)
		this.notifyRelationSubscribers(key)
	}

	planHasManyRemoval(
		parentType: string,
		parentId: string,
		fieldName: string,
		itemId: string,
		type: HasManyRemovalType,
	): void {
		const key = this.getRelationKey(parentType, parentId, fieldName)
		this.journal?.recordHasMany(key)
		this.relations.planHasManyRemoval(key, itemId, type)
		this.notifyRelationSubscribers(key)
	}

	getHasManyPlannedRemovals(
		parentType: string,
		parentId: string,
		fieldName: string,
	): Map<string, HasManyRemovalType> | undefined {
		const key = this.getRelationKey(parentType, parentId, fieldName)
		return this.relations.getHasManyRelation(key)?.plannedRemovals
	}

	/**
	 * Whether some relation plans to delete {@link entityId} through its parent, i.e.
	 * the row goes away with the parent's update rather than with a mutation of its
	 * own (see issue #91).
	 */
	isPlannedForDeleteByParent(entityId: string): boolean {
		return this.relations.isPlannedForDeleteByParent(entityId)
	}

	planHasManyConnection(
		parentType: string,
		parentId: string,
		fieldName: string,
		itemId: string,
		alias?: string,
	): void {
		const key = this.getRelationKey(parentType, parentId, fieldName)
		this.journal?.recordHasMany(key)
		this.relations.planHasManyConnection(key, alias ?? fieldName, itemId)
		this.notifyRelationSubscribers(key)
	}

	/** The connections the next persist will send — relation-level, not per view. */
	getHasManyPlannedConnections(
		parentType: string,
		parentId: string,
		fieldName: string,
	): Set<string> | undefined {
		const key = this.getRelationKey(parentType, parentId, fieldName)
		const relation = this.relations.getHasManyRelation(key)
		if (!relation) return undefined
		return new Set(relation.plannedAdditions.keys())
	}

	reconcileSentHasMany(
		parentType: string,
		parentId: string,
		fieldName: string,
		delta: SentHasManyDelta,
	): RelationReconciliationResult {
		const key = this.getRelationKey(parentType, parentId, fieldName)
		const result = this.relations.reconcileSentHasMany(key, delta)
		this.notifyRelationSubscribers(key)
		return result
	}

	/** Ids of the entities an entity's live relations point at. */
	getLiveChildIds(entityType: string, id: string): string[] {
		return this.relations.getLiveChildIds(`${this.getEntityKey(entityType, id)}:`)
	}

	/** Keys (`type:id`) of the entities with a live relation edge to {@link childId}. */
	getParentKeysForChild(childId: string): Set<string> {
		return this.relations.getParentKeysForChild(childId)
	}

	/**
	 * Drops list creates a persist confirmed without a row to pair them with and lists
	 * the response's unclaimed rows instead. A server write, like {@link reconcileSentHasMany}.
	 * Returns the rows that joined the relation.
	 *
	 * Undo history is cleared: its images still hold the dropped items, and no rekey maps
	 * them to a row, so undoing or redoing would bring back items that no longer exist.
	 */
	supersedeHasManyCreates(
		parentType: string,
		parentId: string,
		fieldName: string,
		change: { readonly dropped: ReadonlySet<string>; readonly adopted: readonly string[] },
	): readonly string[] {
		const key = this.getRelationKey(parentType, parentId, fieldName)
		const adopted = this.relations.supersedeHasManyCreates(key, change.dropped, change.adopted)
		if (change.dropped.size > 0) this.journal?.clear()
		this.notifyRelationSubscribers(key)
		return adopted
	}

	resetHasMany(
		parentType: string,
		parentId: string,
		fieldName: string,
	): void {
		const key = this.getRelationKey(parentType, parentId, fieldName)
		this.journal?.recordHasMany(key)
		this.relations.resetHasMany(key)
		this.notifyRelationSubscribers(key)
	}

	addToHasMany(
		parentType: string,
		parentId: string,
		fieldName: string,
		itemId: string,
		alias?: string,
	): void {
		const key = this.getRelationKey(parentType, parentId, fieldName)
		this.journal?.recordHasMany(key)
		this.relations.addToHasMany(key, alias ?? fieldName, itemId)
		this.notifyRelationSubscribers(key)
	}

	connectExistingToHasMany(
		parentType: string,
		parentId: string,
		fieldName: string,
		itemId: string,
	): void {
		const key = this.getRelationKey(parentType, parentId, fieldName)
		this.journal?.recordHasMany(key)
		this.relations.connectExistingToHasMany(key, fieldName, itemId)
		this.notifyRelationSubscribers(key)
	}

	removeFromHasMany(
		parentType: string,
		parentId: string,
		fieldName: string,
		itemId: string,
		removalType: HasManyRemovalType,
	): void {
		const key = this.getRelationKey(parentType, parentId, fieldName)
		this.journal?.recordHasMany(key)
		// Cancelling the add of a never-persisted child just removes it from the
		// list; its now-unreachable snapshot is no longer reported as a `create` and
		// is collected by the lazy memory sweep.
		if (this.relations.removeFromHasMany(key, itemId, removalType)) {
			this.notifyRelationSubscribers(key)
		}
	}

	moveInHasMany(
		parentType: string,
		parentId: string,
		fieldName: string,
		fromIndex: number,
		toIndex: number,
		alias?: string,
	): void {
		const key = this.getRelationKey(parentType, parentId, fieldName)
		this.journal?.recordHasMany(key)
		this.relations.moveInHasMany(key, alias ?? fieldName, fromIndex, toIndex)
		this.notifyRelationSubscribers(key)
	}

	getHasManyOrderedIds(
		parentType: string,
		parentId: string,
		fieldName: string,
		alias?: string,
	): string[] {
		const key = this.getRelationKey(parentType, parentId, fieldName)
		return this.relations.getHasManyOrderedIds(key, alias ?? fieldName)
	}

	getPresentationHasManyOrderedIds(
		parentType: string,
		parentId: string,
		fieldName: string,
		alias?: string,
	): string[] {
		const key = this.getRelationKey(parentType, parentId, fieldName)
		const view = alias ?? fieldName
		if (!this.meta.isPessimisticInFlight(this.getEntityKey(parentType, parentId))) {
			return this.relations.getHasManyOrderedIds(key, view)
		}

		return [...this.relations.getHasManyView(key, view).serverIds]
	}

	isHasManyItemCreated(
		parentType: string,
		parentId: string,
		fieldName: string,
		itemId: string,
	): boolean {
		const key = this.getRelationKey(parentType, parentId, fieldName)
		return this.relations.getHasManyRelation(key)?.plannedAdditions.get(itemId) === 'created'
	}

	getHasManyCreatedEntities(
		parentType: string,
		parentId: string,
		fieldName: string,
	): Set<string> | undefined {
		const key = this.getRelationKey(parentType, parentId, fieldName)
		const relation = this.relations.getHasManyRelation(key)
		if (!relation) return undefined
		const created = new Set<string>()
		for (const [id, kind] of relation.plannedAdditions) {
			if (kind === 'created') created.add(id)
		}
		return created
	}

	// ==================== Persisting State (delegated to EntityMetaStore) ====================

	isPersisting(entityType: string, id: string): boolean {
		const key = this.getEntityKey(entityType, id)
		return this.meta.isPersisting(key)
	}

	setPersisting(entityType: string, id: string, isPersisting: boolean, pessimistic: boolean = false): void {
		const key = this.getEntityKey(entityType, id)
		const wasPessimistic = this.meta.isPessimisticInFlight(key)
		this.meta.setPersisting(key, isPersisting, pessimistic)
		if (wasPessimistic !== this.meta.isPessimisticInFlight(key)) {
			this.bumpEntitySnapshotVersion(key)
		}
		this.notifyEntitySubscribers(key)
	}

	/**
	 * Returns the snapshot a consumer should DISPLAY for an entity.
	 *
	 * This equals the canonical {@link getEntitySnapshot} except while the entity
	 * is pessimistically in-flight, when it returns the server baseline (data ===
	 * serverData) WITHOUT mutating the store. The canonical snapshot stays dirty,
	 * so dirty tracking, mutation building, and retry are unaffected — only the
	 * presented value is the pre-persist server view.
	 *
	 * Inert until consumers route their display reads through it (see PR 4); a
	 * non-pessimistic entity is returned verbatim, so optimistic mode and the
	 * not-persisting case share this one path.
	 */
	getPresentationSnapshot<T extends object>(entityType: string, id: string): EntitySnapshot<T> | undefined {
		const snapshot = this.getEntitySnapshot<T>(entityType, id)
		if (!snapshot) return undefined

		const key = this.getEntityKey(entityType, id)
		if (!this.meta.isPessimisticInFlight(key)) {
			return snapshot
		}

		return createEntitySnapshot<T>(
			snapshot.id,
			snapshot.entityType,
			snapshot.serverData,
			snapshot.serverData,
			snapshot.version,
		)
	}

	// ==================== Error State (delegated to ErrorStore) ====================

	getFieldErrors(entityType: string, id: string, fieldName: string): readonly FieldError[] {
		const key = this.getRelationKey(entityType, id, fieldName)
		return this.errors.getFieldErrors(key)
	}

	addFieldError(entityType: string, id: string, fieldName: string, error: FieldError): void {
		const key = this.getRelationKey(entityType, id, fieldName)
		this.errors.addFieldError(key, error)
		this.notifyEntitySubscribers(this.getEntityKey(entityType, id))
	}

	clearFieldErrors(
		entityType: string,
		id: string,
		fieldName: string,
		filter?: FieldErrorFilter,
	): void {
		const key = this.getRelationKey(entityType, id, fieldName)
		this.errors.clearFieldErrors(key, filter)
		this.notifyEntitySubscribers(this.getEntityKey(entityType, id))
	}

	clearNonStickyFieldErrors(entityType: string, id: string, fieldName: string): void {
		const key = this.getRelationKey(entityType, id, fieldName)
		if (this.errors.clearNonStickyFieldErrors(key)) {
			this.notifyEntitySubscribers(this.getEntityKey(entityType, id))
		}
	}

	getEntityErrors(entityType: string, id: string): readonly FieldError[] {
		const key = this.getEntityKey(entityType, id)
		return this.errors.getEntityErrors(key)
	}

	addEntityError(entityType: string, id: string, error: FieldError): void {
		const key = this.getEntityKey(entityType, id)
		this.errors.addEntityError(key, error)
		this.notifyEntitySubscribers(key)
	}

	clearEntityErrors(entityType: string, id: string, source?: 'client' | 'server'): void {
		const key = this.getEntityKey(entityType, id)
		this.errors.clearEntityErrors(key, source)
		this.notifyEntitySubscribers(key)
	}

	getRelationErrors(entityType: string, id: string, relationName: string): readonly FieldError[] {
		const key = this.getRelationKey(entityType, id, relationName)
		return this.errors.getRelationErrors(key)
	}

	addRelationError(entityType: string, id: string, relationName: string, error: FieldError): void {
		const key = this.getRelationKey(entityType, id, relationName)
		this.errors.addRelationError(key, error)
		this.notifyRelationSubscribers(key)
	}

	clearRelationErrors(
		entityType: string,
		id: string,
		relationName: string,
		source?: 'client' | 'server',
	): void {
		const key = this.getRelationKey(entityType, id, relationName)
		this.errors.clearRelationErrors(key, source)
		this.notifyRelationSubscribers(key)
	}

	clearAllServerErrors(entityType: string, id: string): void {
		const entityKey = this.getEntityKey(entityType, id)
		const keyPrefix = `${entityType}:${id}:`
		this.errors.clearAllServerErrors(entityKey, keyPrefix)
		this.notifyEntitySubscribers(entityKey)
	}

	clearAllErrors(entityType: string, id: string): void {
		const entityKey = this.getEntityKey(entityType, id)
		const keyPrefix = `${entityType}:${id}:`
		this.errors.clearAllErrors(entityKey, keyPrefix)
		this.notifyEntitySubscribers(entityKey)
	}

	hasClientErrors(entityType: string, id: string): boolean {
		const entityKey = this.getEntityKey(entityType, id)
		const keyPrefix = `${entityType}:${id}:`
		return this.errors.hasClientErrors(entityKey, keyPrefix)
	}

	hasAnyErrors(entityType: string, id: string): boolean {
		const entityKey = this.getEntityKey(entityType, id)
		const keyPrefix = `${entityType}:${id}:`
		return this.errors.hasAnyErrors(entityKey, keyPrefix)
	}

	// ==================== Touched State (delegated to TouchedStore) ====================

	isFieldTouched(entityType: string, id: string, fieldName: string): boolean {
		const key = this.getRelationKey(entityType, id, fieldName)
		return this.touched.isFieldTouched(key)
	}

	setFieldTouched(entityType: string, id: string, fieldName: string, touched: boolean): void {
		const key = this.getRelationKey(entityType, id, fieldName)
		if (this.touched.setFieldTouched(key, touched)) {
			this.notifyEntitySubscribers(this.getEntityKey(entityType, id))
		}
	}

	clearEntityTouchedState(entityType: string, id: string): void {
		const keyPrefix = `${entityType}:${id}:`
		this.touched.clearForEntity(keyPrefix)
		this.notifyEntitySubscribers(this.getEntityKey(entityType, id))
	}

	// ==================== Relation State (delegated to RelationStore) ====================

	getOrCreateRelation(
		parentType: string,
		parentId: string,
		fieldName: string,
		initial: Omit<StoredRelationState, 'version'>,
	): StoredRelationState {
		const key = this.getRelationKey(parentType, parentId, fieldName)
		return this.relations.getOrCreateRelation(key, initial)
	}

	getRelation(
		parentType: string,
		parentId: string,
		fieldName: string,
	): StoredRelationState | undefined {
		const key = this.getRelationKey(parentType, parentId, fieldName)
		return this.relations.getRelation(key)
	}

	getPresentationRelation(
		parentType: string,
		parentId: string,
		fieldName: string,
	): StoredRelationState | undefined {
		const relation = this.getRelation(parentType, parentId, fieldName)
		if (!relation || !this.meta.isPessimisticInFlight(this.getEntityKey(parentType, parentId))) {
			return relation
		}

		return {
			...relation,
			currentId: relation.serverId,
			state: relation.serverState,
			placeholderData: {},
		}
	}

	setRelation(
		parentType: string,
		parentId: string,
		fieldName: string,
		updates: Partial<Omit<StoredRelationState, 'version'>>,
	): void {
		const key = this.getRelationKey(parentType, parentId, fieldName)
		this.journal?.recordRelation(key)
		this.relations.setRelation(key, updates)
		this.notifyRelationSubscribers(key)
	}

	commitRelation(parentType: string, parentId: string, fieldName: string): void {
		const key = this.getRelationKey(parentType, parentId, fieldName)
		this.relations.commitRelation(key)
		this.notifyRelationSubscribers(key)
	}

	reconcileSentRelation(
		parentType: string,
		parentId: string,
		fieldName: string,
		transition: SentHasOneTransition,
	): RelationReconciliationResult {
		const key = this.getRelationKey(parentType, parentId, fieldName)
		const result = this.relations.reconcileSentRelation(key, transition)
		this.notifyRelationSubscribers(key)
		return result
	}

	resetRelation(parentType: string, parentId: string, fieldName: string): void {
		const key = this.getRelationKey(parentType, parentId, fieldName)
		this.journal?.recordRelation(key)
		this.relations.resetRelation(key)
		this.notifyRelationSubscribers(key)
	}

	/**
	 * Commits every relation of an entity. Items listed in `pendingItems` (by relation
	 * key) were not sent in the persist and stay planned.
	 */
	commitAllRelations(
		entityType: string,
		entityId: string,
		pendingItems?: ReadonlyMap<string, ReadonlySet<string>>,
	): void {
		const keyPrefix = `${entityType}:${entityId}:`
		this.relations.commitAllRelations(keyPrefix, pendingItems)
	}

	resetAllRelations(entityType: string, entityId: string): void {
		const keyPrefix = `${entityType}:${entityId}:`
		this.relations.resetAllRelations(keyPrefix)
	}

	// ==================== Subscriptions (delegated to SubscriptionManager) ====================

	subscribeToEntity(entityType: string, id: string, callback: Subscriber): () => void {
		const key = this.getEntityKey(entityType, id)
		return this.subscriptions.subscribeToEntity(key, callback)
	}

	subscribeToRelation(
		parentType: string,
		parentId: string,
		fieldName: string,
		callback: Subscriber,
	): () => void {
		const key = this.getRelationKey(parentType, parentId, fieldName)
		return this.subscriptions.subscribeToRelation(key, callback)
	}

	subscribe(callback: Subscriber): () => void {
		return this.subscriptions.subscribe(callback)
	}

	getVersion(): number {
		return this.subscriptions.getVersion()
	}

	notify(): void {
		this.subscriptions.notify()
	}

	// ==================== Parent-Child Relationships ====================

	/**
	 * Anchors a child under a parent relation. Parent re-render notification is now
	 * DERIVED from the relation store's live edges (see
	 * {@link SubscriptionManager.getParentKeys}), so the only remaining effect is
	 * the reachability one: a child anchored by a parent relation is no longer a
	 * top-level root; its reachability flows through the parent. (No-op for server
	 * children that were never roots.)
	 *
	 * Callers (handles, the action dispatcher) keep calling this on connect so the
	 * root-unregister stays centralized in one place.
	 *
	 * A parent reachable only through the child closes a cycle of creates (a new item
	 * whose has-one points back at its new owner); the child then stays a root. The
	 * choice is made here, once; later changes to the parent's anchors do not revisit it.
	 */
	registerParentChild(parentType: string, parentId: string, childType: string, childId: string): void {
		const childKey = this.getEntityKey(childType, childId)
		if (!this.roots.has(childKey)) return
		if (this.reachability.isReachableOnlyThrough(this.getEntityKey(parentType, parentId), childKey)) return
		// Capture the child's root membership before it is dropped, so undoing the
		// connect/add that anchored it restores it as a reachable create.
		this.recordExistingEntity(childKey)
		this.roots.unregister(childKey)
	}

	// ==================== Partial Snapshot Export/Import ====================

	exportPartialSnapshot(keys: {
		entityKeys: string[]
		relationKeys: string[]
		hasManyKeys: string[]
	}): {
		entitySnapshots: Map<string, EntitySnapshot>
		relationStates: Map<string, StoredRelationState>
		hasManyStates: Map<string, StoredHasManyState>
		entityMetas: Map<string, EntityMeta>
	} {
		return {
			entitySnapshots: this.entitySnapshots.exportSnapshots(keys.entityKeys),
			relationStates: this.relations.exportRelationStates(keys.relationKeys),
			hasManyStates: this.relations.exportHasManyStates(keys.hasManyKeys),
			entityMetas: this.meta.exportMetas(keys.entityKeys),
		}
	}

	importPartialSnapshot(snapshot: {
		entitySnapshots: Map<string, EntitySnapshot>
		relationStates: Map<string, StoredRelationState>
		hasManyStates: Map<string, StoredHasManyState>
		entityMetas: Map<string, EntityMeta>
	}): void {
		this.subscriptions.batchNotifications(() => {
			const entityKeys = this.entitySnapshots.importSnapshots(snapshot.entitySnapshots)
			this.meta.importMetas(snapshot.entityMetas)
			const relationKeys = this.relations.importRelationStates(snapshot.relationStates)
			const hasManyKeys = this.relations.importHasManyStates(snapshot.hasManyStates)

			this.subscriptions.notify()
			for (const key of entityKeys) this.subscriptions.notifyEntityDirect(key)
			for (const key of [...relationKeys, ...hasManyKeys]) this.subscriptions.notifyRelationDirect(key)
		})
	}

	// ==================== Undo Journal Target (cell capture / restore) ====================

	/**
	 * Captures the editable-layer pre-image of an entity cell: the current snapshot
	 * (data + baseline), plus the meta and root membership needed to restore or
	 * re-create it. `present: false` means the entity did not exist — undo removes it.
	 */
	exportEntityCell(key: string): EntityCellImage {
		const snapshot = this.entitySnapshots.get(key)
		if (!snapshot) {
			return { kind: 'entity', key, present: false }
		}
		return {
			kind: 'entity',
			key,
			present: true,
			snapshot,
			existsOnServer: this.meta.existsOnServer(key),
			isScheduledForDeletion: this.meta.isScheduledForDeletion(key),
			isRoot: this.roots.has(key),
		}
	}

	exportRelationCell(key: string): RelationCellImage {
		const state = this.relations.getRelation(key)
		if (!state) return { kind: 'relation', key, present: false }
		return {
			kind: 'relation',
			key,
			present: true,
			state: { ...state, placeholderData: { ...state.placeholderData } },
		}
	}

	/**
	 * Live server-member ids of a has-many list by its raw relation key. Used by the
	 * journal's rekey to rebase a pre-image when a just-persisted create became a
	 * permanent member of the list (membership rebase for sealed creates).
	 */
	getLiveHasManyServerIds(relationKey: string): ReadonlyMap<string, ReadonlySet<string>> {
		return this.relations.collectHasManyViewServerIds(relationKey)
	}

	exportHasManyCell(key: string): HasManyCellImage {
		const state = this.relations.getHasManyState(key)
		if (!state) return { kind: 'hasMany', key, present: false }
		return {
			kind: 'hasMany',
			key,
			present: true,
			// getHasMany already returns a deep copy; the image owns it outright.
			state,
		}
	}

	/**
	 * Entry-closure export: starting from the given seed ids, walks and exports the
	 * entity + owned-relation cell images of every created, currently-unreachable
	 * subtree — the exact `!existsOnServer && !reachable` set {@link sweepUnreachableCreated}
	 * may reclaim. Referenced children (has-one currentId, has-many members / planned
	 * additions) are pushed back on the worklist, so nested created grandchildren are
	 * captured transitively. Lets an undo restore a detached create even after a sweep.
	 */
	exportUnreachableCreatedSubgraph(seedIds: ReadonlySet<string>): JournalCellImage[] {
		const reachable = this.reachability.computeReachableCreated()
		const images: JournalCellImage[] = []
		const visited = new Set<string>()
		const worklist: string[] = [...seedIds]

		while (worklist.length > 0) {
			const id = worklist.pop()!
			const key = this.entitySnapshots.keyForId(id)
			if (!key || visited.has(key)) continue
			visited.add(key)
			// The sweep gate: only created, currently-unreachable entities are reclaimed.
			if (this.meta.existsOnServer(key) || reachable.has(key)) continue
			if (!this.entitySnapshots.has(key)) continue // placeholder-only: nothing to restore

			images.push(this.exportEntityCell(key))

			const ownerPrefix = `${key}:`
			for (const relationKey of this.relations.getOwnedRelationKeys(ownerPrefix)) {
				const image = this.exportRelationCell(relationKey)
				images.push(image)
				if (image.state?.currentId) worklist.push(image.state.currentId)
			}
			for (const hasManyKey of this.relations.getOwnedHasManyKeys(ownerPrefix)) {
				const image = this.exportHasManyCell(hasManyKey)
				images.push(image)
				if (image.state) {
					for (const view of image.state.views.values()) {
						if (view.orderedIds) worklist.push(...view.orderedIds)
					}
					for (const additionId of image.state.plannedAdditions.keys()) worklist.push(additionId)
				}
			}
		}

		return images
	}

	/**
	 * Restores a set of cell pre-images through the write paths (so the edge index
	 * reconciles and the reachability cache invalidates). Order matters: present
	 * entities are restored/recreated first so relations can reference live targets,
	 * then present relations, then un-creates, then dropped relations.
	 */
	applyJournalImages(images: JournalCellImage[]): void {
		const presentEntities: EntityCellImage[] = []
		const presentRelations: Array<RelationCellImage | HasManyCellImage> = []
		const absentEntities: EntityCellImage[] = []
		const absentRelations: Array<RelationCellImage | HasManyCellImage> = []

		for (const img of images) {
			if (img.kind === 'entity') {
				;(img.present ? presentEntities : absentEntities).push(img)
			} else {
				;(img.present ? presentRelations : absentRelations).push(img)
			}
		}

		// removeEntity notifies; the batch holds that back until the restore is complete.
		this.subscriptions.batchNotifications(() => {
			for (const img of presentEntities) this.applyEntityImage(img)
			for (const img of presentRelations) this.applyRelationImage(img)
			for (const img of absentEntities) {
				const [type, id] = splitEntityKey(img.key)
				this.removeEntity(type, id)
			}
			for (const img of absentRelations) {
				if (img.kind === 'relation') this.relations.removeRelationState(img.key)
				else this.relations.removeHasManyState(img.key)
			}

			this.subscriptions.notify()
			for (const img of images) this.notifyRestoredCell(img)
		})
	}

	private notifyRestoredCell(img: JournalCellImage): void {
		if (img.kind === 'entity') {
			this.subscriptions.notifyEntityDirect(img.key)
			return
		}
		this.subscriptions.notifyRelationDirect(img.key)
		this.subscriptions.notifyEntityDirect(entityKeyOfRelationKey(img.key))
	}

	private applyEntityImage(img: EntityCellImage): void {
		const snapshot = img.snapshot!
		const live = this.entitySnapshots.get(img.key)
		if (live) {
			// Splice the editable layer (data) onto the LIVE server baseline; keep the
			// live id so an undo after persist re-dirties against the current baseline.
			const spliced = createEntitySnapshot(
				live.id,
				live.entityType,
				{ ...(snapshot.data as Record<string, unknown>), id: live.id },
				live.serverData,
				live.version + 1,
			)
			this.entitySnapshots.importSnapshots(new Map([[img.key, spliced]]))
			this.meta.importMetas(new Map([[img.key, {
				existsOnServer: this.meta.existsOnServer(img.key),
				isScheduledForDeletion: img.isScheduledForDeletion ?? false,
			}]]))
		} else {
			// Entity is gone (swept / un-created): recreate it from the captured snapshot.
			this.entitySnapshots.importSnapshots(new Map([[img.key, snapshot]]))
			this.meta.importMetas(new Map([[img.key, {
				existsOnServer: img.existsOnServer ?? false,
				isScheduledForDeletion: img.isScheduledForDeletion ?? false,
			}]]))
		}
		if (img.isRoot) this.roots.register(img.key)
		else this.roots.unregister(img.key)
	}

	private applyRelationImage(img: RelationCellImage | HasManyCellImage): void {
		if (img.kind === 'relation') {
			const s = img.state!
			const live = this.relations.getRelation(img.key)
			this.relations.importRelationStates(new Map([[img.key, {
				currentId: s.currentId,
				state: s.state,
				placeholderData: { ...s.placeholderData },
				serverId: live ? live.serverId : s.serverId,
				serverState: live ? live.serverState : s.serverState,
				version: (live?.version ?? s.version) + 1,
			}]]))
		} else {
			const s = img.state!
			const live = this.relations.getHasManyState(img.key)
			// The editable layer (planned writes, manual ordering) comes from the image;
			// the server baseline always from the live state, which may have advanced
			// since the gesture. A view the image does not know did not exist before the
			// gesture — the gesture itself may have created it — so it had no arranged
			// order to restore and falls back to the default order of the restored writes.
			const views = new Map(live?.views ?? [])
			for (const [alias, view] of views) {
				const recorded = s.views.get(alias)
				views.set(alias, {
					serverIds: new Set(view.serverIds),
					orderedIds: recorded?.orderedIds ? [...recorded.orderedIds] : null,
					membership: view.membership,
				})
			}
			for (const [alias, recorded] of s.views) {
				if (!views.has(alias)) views.set(alias, recorded)
			}
			this.relations.importHasManyStates(new Map([[img.key, {
				views,
				plannedRemovals: new Map(s.plannedRemovals),
				plannedAdditions: new Map(s.plannedAdditions),
				version: (live?.version ?? s.version) + 1,
			}]]))
		}
	}

	// ==================== Dirty Tracking (delegated to DirtyTracker) ====================

	/**
	 * Sum of the monotonic mutation counters of every sub-store {@link getAllDirtyEntities}
	 * reads. Strictly increasing, so an unchanged value proves no write could have
	 * changed the dirty set — the cache key {@link ChangeRegistry} memoizes the
	 * full-store scan on.
	 *
	 * Deliberately NOT derived from {@link getVersion} (the notification version):
	 * several writes change dirtiness without notifying — `createEntity` registers
	 * its root after its last notify, `registerParentChild` un-registers one,
	 * and `commit/resetAllRelations` never notify —
	 * so a notification-keyed memo would serve a stale result. Counters bump inside
	 * the write itself and cannot be bypassed that way.
	 *
	 * The entity snapshot store contributes its data-write counter alone: it bumps
	 * on a superset of the writes `getMutationVersion()` covers.
	 *
	 * REQUIRES snapshot values to be replaced, never mutated in place.
	 * `createEntitySnapshot` freezes only the top level, so a nested object inside
	 * `data` (a rich-text JSON payload, say) stays writable. Editing one in place
	 * changes dirtiness without touching any counter, and the memo will serve the
	 * pre-edit answer — where the former unconditional scan happened to notice it on
	 * the next read. The store already implies this rule by freezing at all; the memo
	 * is what makes breaking it consequential.
	 *
	 * @internal Cache key for the dirty-scan memo. Monotonic and otherwise
	 * meaningless — the absolute value carries no consumer-facing information.
	 */
	getDirtyVersion(): number {
		return this.entitySnapshots.getDataWriteVersion()
			+ this.meta.getMutationVersion()
			+ this.meta.getEditableWriteVersion()
			+ this.relations.getMutationVersion()
			+ this.roots.getMutationVersion()
	}

	getAllDirtyEntities(): Array<{
		entityType: string
		entityId: string
		changeType: 'create' | 'update' | 'delete'
	}> {
		return this.dirtyTracker.getAllDirtyEntities()
	}

	/**
	 * Removes the snapshots of created (never-persisted) entities that are no longer
	 * reachable from any root — the lazy memory sweep that replaces eager purge.
	 *
	 * Correctness never depends on this (unreachable creates are already excluded
	 * from getAllDirtyEntities); it only reclaims memory. Run it off the hot path,
	 * e.g. once a persist settles. Shared (diamond) children are kept because
	 * reachability reports them as live as long as any parent references them.
	 */
	sweepUnreachableCreated(): void {
		const reachable = this.reachability.computeReachableCreated()
		for (const key of [...this.entitySnapshots.keys()]) {
			if (this.meta.existsOnServer(key)) continue
			if (reachable.has(key)) continue
			const separator = key.indexOf(':')
			if (separator === -1) continue
			this.removeEntity(key.slice(0, separator), key.slice(separator + 1))
		}
	}

	getDirtyFields(entityType: string, entityId: string): string[] {
		return this.dirtyTracker.getDirtyFields(entityType, entityId)
	}

	getDirtyRelations(entityType: string, entityId: string): string[] {
		return this.dirtyTracker.getDirtyRelations(entityType, entityId)
	}

	commitFields(entityType: string, entityId: string, fieldNames: string[]): void {
		const key = this.getEntityKey(entityType, entityId)
		this.entitySnapshots.commitFields(key, fieldNames)
		this.notifyEntitySubscribers(key)
	}

	// ==================== Utility ====================

	clear(): void {
		this.entitySnapshots.clear()
		this.meta.clear()
		this.relations.clear()
		this.errors.clear()
		this.touched.clear()
		this.roots.clear()
		this.rekeyOrchestrator.clear()
		this.hasManyTotalCounts.clear()
		// Undo history describes the now-wiped world; drop it with the store.
		this.journal?.clear()

		// Every subscription's data just disappeared, so notify entity/relation subscribers too —
		// a global-only notify leaves them rendering wiped data with no consumer-side remedy.
		this.subscriptions.notifyAll()
	}
}

/**
 * Splits an entity key "entityType:id" into its parts. Entity ids never contain
 * ':' (store-wide invariant), so the first ':' is the type/id boundary.
 */
function splitEntityKey(key: string): [string, string] {
	const i = key.indexOf(':')
	return [key.slice(0, i), key.slice(i + 1)]
}

/**
 * Derives the owning entity key "entityType:id" from a relation/has-many key
 * "entityType:id:fieldName".
 */
function entityKeyOfRelationKey(key: string): string {
	const first = key.indexOf(':')
	const second = key.indexOf(':', first + 1)
	return second === -1 ? key : key.slice(0, second)
}

/** A has-many view's key: the relation key and the alias the view was read under. */
function hasManyViewKey(relationKey: string, alias: string): string {
	return `${relationKey}@${alias}`
}

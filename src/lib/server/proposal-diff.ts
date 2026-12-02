import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { error } from '@sveltejs/kit';
import { nanoid } from '$lib/utils';
import { restoreRemovedItems } from '$lib/proposal-selection';
import { syncOperationSchema, type ProposalChange, type ProposalDiff, type SyncOperation } from '$lib/validations';
import type { AiDb } from './ai';
import { items, lists } from './db/schema';
import { processSyncWrites } from './sync';

type ListItem = typeof items.$inferSelect;
type DiffGroup = ProposalDiff['groups'][number];

function groupChanged({ before, after }: DiffGroup) {
	return before.length !== after.length || before.some(({ id }, index) => id !== after[index]?.id);
}

export class ProposalListConflict extends Error {
	constructor() {
		super('The list changed after this proposal was prepared. Ask the agent to revise the proposal before applying it.');
	}
}

function readItems(db: AiDb, listId: string) {
	return db.select().from(items).where(and(eq(items.listId, listId), isNull(items.deletedAt)))
		.orderBy(asc(items.rank), asc(items.id));
}

function groupItems(rows: ListItem[], group: string): DiffGroup['before'] {
	return rows.filter((item) => (item.groupName ?? '') === group)
		.map(({ id, name, done, updatedSeq }) => ({ id, name, done, updatedSeq }));
}

export async function buildProposalDiff(db: AiDb, listId: string, changes: ProposalChange[], title?: string): Promise<ProposalDiff> {
	const rows = await readItems(db, listId);
	const byId = new Map(rows.map((item) => [item.id, item]));
	const groupNames = new Set(rows.map((item) => item.groupName ?? ''));
	const groups = new Map<string, DiffGroup>();
	const positions = new Map(rows.map((item) => [item.id, item.groupName ?? '']));
	const targets = new Set<string>();

	function group(name: string) {
		const existing = groups.get(name);
		if (existing) return existing;
		if (name && !groupNames.has(name)) error(400, 'Use an existing group or General');
		const before = groupItems(rows, name);
		const next = { name, before, after: before.map(({ id, name, done }) => ({ id, name, done })) };
		groups.set(name, next);
		return next;
	}

	function position(items: DiffGroup['after'], afterItemId: string | null | undefined) {
		if (afterItemId === undefined) return items.length;
		if (afterItemId === null) return 0;
		const index = items.findIndex(({ id }) => id === afterItemId);
		if (index === -1) error(400, 'The placement item must be in the destination group');
		return index + 1;
	}

	for (const change of changes) {
		if (change.type === 'add') {
			const destination = group(change.groupName).after;
			destination.splice(position(destination, change.afterItemId), 0, {
				id: nanoid(), name: change.name, done: false
			});
			continue;
		}
		const item = byId.get(change.itemId);
		const currentGroup = positions.get(change.itemId);
		if (!item || currentGroup === undefined) error(404, 'Item not found on this list');
		if (targets.has(change.itemId)) error(400, 'Use one change per existing item');
		targets.add(change.itemId);
		const source = group(currentGroup).after;
		const index = source.findIndex(({ id }) => id === change.itemId);
		const [removed] = source.splice(index, 1);
		if (change.type === 'remove') {
			positions.delete(change.itemId);
			continue;
		}
		const destinationGroup = change.groupName ?? currentGroup;
		const destination = group(destinationGroup).after;
		destination.splice(position(destination, change.afterItemId), 0, removed);
		positions.set(change.itemId, destinationGroup);
	}
	const ordered = [...groups.values()].sort((a, b) => a.name < b.name ? -1 : Number(a.name > b.name));
	const changed = ordered.filter(groupChanged);
	if (!changed.length) error(400, 'The proposal would leave the list as it is');
	return { title, changes, groups: changed };
}

export async function applyProposalDiff(
	db: AiDb, listId: string, userId: string, diff: ProposalDiff,
	excludedAdditions: ReadonlySet<string>, excludedRemovals: ReadonlySet<string>
) {
	let groups = diff.groups;
	if (excludedAdditions.size || excludedRemovals.size) {
		const existingIds = new Set(groups.flatMap(({ before }) => before.map(({ id }) => id)));
		const additionIds = new Set(groups.flatMap(({ after }) =>
			after.filter(({ id }) => !existingIds.has(id)).map(({ id }) => id)
		));
		const removalIds = new Set(diff.changes.flatMap((change) => change.type === 'remove' ? [change.itemId] : []));
		if ([...excludedAdditions].some((id) => !additionIds.has(id)) ||
			[...excludedRemovals].some((id) => !removalIds.has(id))) error(400, 'Only proposed additions and removals can be skipped');
		groups = groups.map((group) => ({
			...group, after: restoreRemovedItems(group, group.after.filter(({ id }) => !excludedAdditions.has(id)), excludedRemovals)
		})).filter(groupChanged);
		if (!groups.length) error(400, 'Select at least one change to apply');
	}

	// Lock the list against new item inserts and lock current rows before checking the reviewed snapshot.
	await db.select({ id: lists.id }).from(lists).where(eq(lists.id, listId)).for('update');
	const rows = await readItems(db, listId).for('update');
	for (const { name, before } of groups) {
		const current = groupItems(rows, name);
		if (before.length !== current.length || before.some((item, index) =>
			item.id !== current[index].id || item.updatedSeq !== current[index].updatedSeq)) {
			throw new ProposalListConflict();
		}
	}
	const finalIds = new Set(groups.flatMap(({ after }) => after.map(({ id }) => id)));
	const existing = new Map(rows.map((item) => [item.id, item]));
	const now = Date.now();
	const operations: SyncOperation[] = [];
	for (const { before, after, name } of groups) {
		for (const { id } of before) {
			if (finalIds.has(id)) continue;
			const updatedAt = new Date(Math.max(now, existing.get(id)!.updatedAt.getTime() + 1));
			operations.push(syncOperationSchema.parse({
				id: nanoid(), entity: 'item', type: 'UPDATE', data: { id, updatedAt, deletedAt: updatedAt }
			}));
		}
		for (const [index, item] of after.entries()) {
			const old = existing.get(item.id);
			const rank = (index + 1) * 1024;
			if (old && old.rank === rank && (old.groupName ?? '') === name) continue;
			const updatedAt = new Date(Math.max(now, old ? old.updatedAt.getTime() + 1 : now));
			operations.push(syncOperationSchema.parse({
				id: nanoid(), entity: 'item', type: old ? 'UPDATE' : 'INSERT',
				data: old ? { id: item.id, groupName: name, rank, updatedAt } :
					{ ...item, listId, groupName: name, rank, updatedAt }
			}));
		}
	}
	return writeProposalItems(db, listId, userId, operations);
}

export async function writeProposalItems(db: AiDb, listId: string, userId: string, operations: SyncOperation[]) {
	const { results, writtenItemIds } = await processSyncWrites(db, userId, operations);
	if (results.some(({ status }) => status !== 'success')) throw new ProposalListConflict();
	if (!writtenItemIds.length) return [];

	return (await db.select({
		id: items.id, listId: items.listId, name: items.name, groupName: items.groupName,
		rank: items.rank, done: items.done, deletedAt: items.deletedAt, updatedAt: items.updatedAt
	}).from(items).where(and(eq(items.listId, listId), inArray(items.id, writtenItemIds))))
		.map((item) => ({ ...item, groupName: item.groupName ?? '' }));
}

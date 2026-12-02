import { accountFetch } from './account-fetch';
import { db, type LocalList, type LocalItem } from '$lib/client/db';
import { slugify, isReservedSlug, nanoid } from '$lib/utils';
import { syncManager } from './sync.svelte';
import { now as hlcNow } from './hlc';
import { aiListStateSchema, aiDecisionResultSchema, listDescriptionSchema, type AiDecision } from '$lib/validations';
import { z } from 'zod';

export async function createList(name: string, userId: string) {
	const id = nanoid();
	let slug = slugify(name) || 'untitled';

	// Check for collisions in local DB or reserved slugs
	const existing = await db.lists.where('slug').equals(slug).first();
	if (existing || isReservedSlug(slug)) {
		slug = `${slug}-${Math.random().toString(36).slice(2, 6)}`;
	}

	const newList: LocalList = {
		id,
		slug,
		name,
		createdBy: userId,
		createdAt: new Date(),
		isLocalOnly: true
	};

	await db.transaction('rw', db.lists, db.syncQueue, async () => {
		await db.lists.add(newList);

		// Queue sync (matches the new schema with id inside data)
		await db.syncQueue.add({
			id: nanoid(), // Sync operation tracking ID
			type: 'INSERT',
			entity: 'list',
			data: newList,
			timestamp: Date.now()
		});
	});

	syncManager.processQueue();
	return id;
}

export async function updateListDescription(listId: string, value: string) {
	const description = listDescriptionSchema.parse(value);
	await db.transaction('rw', db.lists, db.syncQueue, async () => {
		const list = await db.lists.get(listId);
		if (!list) throw new Error('List not found.');
		await db.lists.update(listId, { description });
		await db.syncQueue.add({
			id: nanoid(), entity: 'list', type: 'UPDATE', data: { ...list, description }, timestamp: Date.now()
		});
	});
	void syncManager.processQueue();
}

export async function addItem(listId: string, name: string, groupName: string = "") {
	const id = nanoid();
	const newItem: LocalItem = {
		id,
		listId,
		name,
		groupName,
		rank: Date.now(),
		done: false,
		deletedAt: null,
		updatedAt: hlcNow(),
		isLocalOnly: true
	};

	await db.transaction('rw', db.items, db.syncQueue, async () => {
		await db.items.add(newItem);

		await db.syncQueue.add({
			id: nanoid(),
			type: 'INSERT',
			entity: 'item',
			data: newItem,
			timestamp: Date.now()
		});
	});

	syncManager.processQueue();
	return id;
}

export async function updateItem(itemId: string, data: Partial<LocalItem>) {
	const now = hlcNow();
	await db.transaction('rw', db.items, db.syncQueue, async () => {
		await db.items.update(itemId, { ...data, updatedAt: now });

		await db.syncQueue.add({
			id: nanoid(),
			type: 'UPDATE',
			entity: 'item',
			data: { ...data, id: itemId, updatedAt: now }, // Include id inside data
			timestamp: Date.now()
		});
	});

	syncManager.processQueue();
}

export async function updateItems(updates: { id: string; data: Partial<LocalItem> }[]) {
	if (updates.length === 0) return;
	
	const now = hlcNow();
	const timestamp = Date.now();
	
	// Prepare bulk item updates
	await db.transaction('rw', db.items, db.syncQueue, async () => {
		const ids = updates.map(u => u.id);
		const currentItems = await db.items.bulkGet(ids);
		const itemMap = new Map(currentItems.filter(Boolean).map(i => [i!.id, i!]));

		const itemUpdates = updates.map(({ id, data }) => {
			const current = itemMap.get(id);
			return {
				...current,
				...data,
				updatedAt: now
			} as LocalItem;
		});

		await db.items.bulkPut(itemUpdates);

		// Prepare bulk sync queue operations
		const syncOps = updates.map(({ id, data }) => ({
			id: nanoid(),
			type: 'UPDATE' as const,
			entity: 'item' as const,
			data: { ...data, id, updatedAt: now }, // Include id inside data
			timestamp
		}));

		await db.syncQueue.bulkPut(syncOps);
	});

	syncManager.processQueue();
}

export async function deleteItem(itemId: string) {
	const now = hlcNow();
	await db.transaction('rw', db.items, db.syncQueue, async () => {
		await db.items.update(itemId, { deletedAt: now, updatedAt: now });

		await db.syncQueue.add({
			id: nanoid(),
			type: 'UPDATE',
			entity: 'item',
			data: { id: itemId, deletedAt: now, updatedAt: now }, // Include updatedAt
			timestamp: Date.now()
		});
	});

	syncManager.processQueue();
}

export async function deleteList(listId: string) {
	await db.transaction('rw', db.lists, db.items, db.syncQueue, async () => {
		await db.lists.delete(listId);
		await db.items.where('listId').equals(listId).delete();

		await db.syncQueue.add({
			id: nanoid(),
			type: 'DELETE',
			entity: 'list',
			data: { id: listId }, // Include id inside data
			timestamp: Date.now()
		});
	});

	syncManager.processQueue();
}

export async function renameGroup(listId: string, oldName: string, newName: string) {
	const actualOldName = oldName === "GENERAL" ? "" : oldName;
	const actualNewName = newName === "GENERAL" ? "" : newName;
	
	const groupItems = await db.items.where({ listId, groupName: actualOldName }).toArray();
	if (groupItems.length === 0) return;

	const updates = groupItems.map(item => ({
		id: item.id,
		data: { groupName: actualNewName }
	}));

	await updateItems(updates);
}

export async function deleteGroup(listId: string, groupName: string) {
	const actualGroupName = groupName === "GENERAL" ? "" : groupName;
	const groupItems = await db.items.where({ listId, groupName: actualGroupName }).toArray();
	
	for (const item of groupItems) {
		await deleteItem(item.id);
	}
}

export async function shareList(listId: string, expiresAt: string | null) {
	const res = await accountFetch(`/api/lists/${listId}/share`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ expiresAt }),
	});
	
	if (!res.ok) {
		throw new Error(`Failed to generate share link: ${res.statusText}`);
	}
	
	return await res.json();
}

export class AiProposalConflict extends Error {}
export class AiProposalListConflict extends AiProposalConflict {}

export class AiProposalGroupConflict extends AiProposalConflict {
	constructor(public missingGroups: string[], public groups: string[]) {
		super('Choose a new group for the affected items.');
	}
}

const groupConflictSchema = z.object({
	code: z.literal('GROUP_CHANGED'),
	missingGroups: z.array(z.string()),
	groups: z.array(z.string())
});

export async function getAiProposals(listId: string) {
	const response = await accountFetch(`/api/lists/${encodeURIComponent(listId)}/ai`);
	if (!response.ok) throw new Error('Could not load AI proposals.');
	const parsed = aiListStateSchema.safeParse(await response.json());
	if (!parsed.success) throw new Error('Could not load AI proposals.');
	return parsed.data.proposals;
}

export async function decideAiProposal(listId: string, proposalId: string, decision: AiDecision) {
	const database = db;
	const response = await accountFetch(`/api/lists/${encodeURIComponent(listId)}/ai/proposals/${encodeURIComponent(proposalId)}`, {
		method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(decision)
	});
	if (response.status === 409) {
		const body = await response.json().catch(() => null);
		if (body?.code === 'LIST_CHANGED') throw new AiProposalListConflict(body.message);
		const conflict = groupConflictSchema.safeParse(body);
		if (conflict.success) throw new AiProposalGroupConflict(conflict.data.missingGroups, conflict.data.groups);
		throw new AiProposalConflict();
	}
	if (!response.ok) throw new Error('Could not review the AI proposal. Try again.');
	const result = aiDecisionResultSchema.safeParse(await response.json());
	if (!result.success || result.data.id !== proposalId || result.data.listId !== listId ||
		result.data.status !== decision.decision) throw new Error('Could not confirm the AI proposal decision. Refresh before retrying.');
	if (result.data.status === 'accepted' && database === db) {
		const { appliedItems } = result.data;
		if (appliedItems?.length) {
			try {
				await syncManager.applyProposalItems(appliedItems);
			} catch {
				// The decision is already committed. Let normal sync retry the local update.
				void syncManager.pullDelta();
			}
		} else {
			// A repeated decision can succeed without returning the original writes.
			void syncManager.pullDelta();
		}
	}
	return result.data;
}

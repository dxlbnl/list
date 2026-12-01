import { describe, it, expect, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { users, lists, listUsers, items } from '$lib/server/db/schema';
import type { SyncOperation } from '$lib/validations';
import { createTestDb, type TestDb } from '$lib/test/pglite';
import { processSyncBatch } from './sync';

const USER = 'user-1';
const LIST = 'list-1';

/** Seed one user who owns + is a member of one list, so item upserts authorize. */
async function seedListMember(h: TestDb) {
	await h.db.insert(users).values({ id: USER, email: null });
	await h.db.insert(lists).values({ id: LIST, slug: 'groceries', name: 'Groceries', createdBy: USER, createdAt: new Date() });
	await h.db.insert(listUsers).values({ listId: LIST, userId: USER });
}

it('requires membership in both the current and destination list', async () => {
	const h = await createTestDb();
	try {
		await seedListMember(h);
		const other = 'other-list';
		await h.db.insert(lists).values({ id: other, slug: 'other', name: 'Other', createdBy: USER });
		await h.db.insert(items).values([
			{ id: 'here', listId: LIST, name: 'Here', rank: 1 },
			{ id: 'there', listId: other, name: 'There', rank: 1 }
		]);
		const move = (id: string, list_id: string) => processSyncBatch(h.db, USER, [{
			id, entity: 'item', type: 'UPDATE', data: { id, list_id, name: 'Updated item', updated_at: '2090-01-01T00:00:00Z' }
		}]);
		expect((await move('here', other)).results[0].status).toBe('ignored');
		expect((await move('there', LIST)).results[0].status).toBe('ignored');
		await h.db.insert(listUsers).values({ listId: other, userId: USER });
		expect((await move('here', other)).results[0].status).toBe('success');
		expect((await h.db.select().from(items).where(eq(items.id, 'here')))[0].listId).toBe(other);
	} finally {
		await h.close();
	}
}, 30_000);

describe('processSyncBatch — same-id INSERT + UPDATE coalescing', () => {
	let h: TestDb;
	afterEach(async () => {
		await h?.close();
	});

	it('preserves the item when an INSERT and a later UPDATE for the same id batch together', async () => {
		h = await createTestDb();
		await seedListMember(h);

		const t1 = new Date('2026-01-01T00:00:00.000Z').toISOString();
		const t2 = new Date('2026-01-01T00:00:01.000Z').toISOString();

		// The real offline scenario: addItem then toggleDone before the first flush →
		// both ops in one batch. The UPDATE is a partial (only `done` + `updated_at`).
		const ops: SyncOperation[] = [
			{
				id: 'op-insert',
				entity: 'item',
				type: 'INSERT',
				data: { id: 'item-1', list_id: LIST, name: 'Milk', group_name: '', rank: 1, done: false, deleted_at: null, updated_at: t1 }
			},
			{
				id: 'op-update',
				entity: 'item',
				type: 'UPDATE',
				data: { id: 'item-1', done: true, updated_at: t2 }
			}
		];

		const { results } = await processSyncBatch(h.db, USER, ops);

		const rows = await h.db.select().from(items).where(eq(items.id, 'item-1'));
		expect(rows).toHaveLength(1);
		expect(rows[0].name).toBe('Milk'); // mandatory field from the INSERT
		expect(rows[0].rank).toBe(1); // mandatory field from the INSERT
		expect(rows[0].done).toBe(true); // mutable field from the UPDATE
		expect(results.every((r) => r.status !== 'ignored')).toBe(true);
	}, 30_000);
});

describe('processSyncBatch — list INSERT authz (created_by cannot be spoofed)', () => {
	let h: TestDb;
	afterEach(async () => {
		await h?.close();
	});

	it('forces created_by to the authenticated user on a new-list INSERT', async () => {
		h = await createTestDb();
		const ATTACKER = 'attacker';
		const VICTIM = 'victim';
		await h.db.insert(users).values([
			{ id: ATTACKER, email: null },
			{ id: VICTIM, email: null }
		]);

		const ops: SyncOperation[] = [
			{
				id: 'op-1',
				entity: 'list',
				type: 'INSERT',
				data: { id: 'list-x', slug: 'mine', name: 'Mine', created_by: VICTIM, created_at: new Date('2026-01-01T00:00:00.000Z').toISOString() }
			}
		];

		await processSyncBatch(h.db, ATTACKER, ops);

		const rows = await h.db.select().from(lists).where(eq(lists.id, 'list-x'));
		expect(rows).toHaveLength(1);
		expect(rows[0].createdBy).toBe(ATTACKER); // not the spoofed VICTIM
	}, 30_000);
});

describe('processSyncBatch — concurrent list create with same (user, slug)', () => {
	let h: TestDb;
	afterEach(async () => {
		await h?.close();
	});

	it('renames the colliding slug instead of aborting the whole batch', async () => {
		h = await createTestDb();
		await h.db.insert(users).values({ id: USER, email: null });

		const at = new Date('2026-01-01T00:00:00.000Z').toISOString();
		const ops: SyncOperation[] = [
			{ id: 'op-a', entity: 'list', type: 'INSERT', data: { id: 'list-a', slug: 'groceries', name: 'A', created_by: USER, created_at: at } },
			{ id: 'op-b', entity: 'list', type: 'INSERT', data: { id: 'list-b', slug: 'groceries', name: 'B', created_by: USER, created_at: at } }
		];

		const { results } = await processSyncBatch(h.db, USER, ops);

		const rows = await h.db.select().from(lists).where(eq(lists.createdBy, USER));
		expect(rows).toHaveLength(2); // both lists land — no aborted batch
		const slugs = rows.map((r) => r.slug).sort();
		expect(slugs.filter((s) => s === 'groceries')).toHaveLength(1); // one keeps it
		expect(slugs.some((s) => s !== 'groceries' && s.startsWith('groceries-'))).toBe(true); // other renamed
		expect(results.every((r) => r.status !== 'ignored')).toBe(true);
	}, 30_000);
});

describe('processSyncBatch — cursor delta (fold pull into push response)', () => {
	let h: TestDb;
	afterEach(async () => {
		await h?.close();
	});

	it('returns member-visible rows changed since the cursor and advances it', async () => {
		h = await createTestDb();
		await seedListMember(h);

		const t1 = new Date('2026-01-01T00:00:00.000Z').toISOString();
		const insert: SyncOperation[] = [
			{ id: 'op-i', entity: 'item', type: 'INSERT', data: { id: 'item-1', list_id: LIST, name: 'Milk', group_name: '', rank: 1, done: false, deleted_at: null, updated_at: t1 } }
		];

		// From cursor 0 the delta returns the just-written item and advances the cursor.
		const first = await processSyncBatch(h.db, USER, insert, 0);
		expect(first.changes.items.map((r) => r.id)).toContain('item-1');
		expect(first.cursor).toBeGreaterThan(0);

		// A pull with the up-to-date cursor and no ops returns nothing new.
		const second = await processSyncBatch(h.db, USER, [], first.cursor);
		expect(second.changes.items).toHaveLength(0);
		expect(second.changes.lists).toHaveLength(0);

		// A later edit shows up in a delta taken from the *old* cursor, with a higher cursor.
		const t2 = new Date('2026-01-01T00:00:02.000Z').toISOString();
		const update: SyncOperation[] = [
			{ id: 'op-u', entity: 'item', type: 'UPDATE', data: { id: 'item-1', done: true, updated_at: t2 } }
		];
		await processSyncBatch(h.db, USER, update, first.cursor);
		const third = await processSyncBatch(h.db, USER, [], first.cursor);
		expect(third.changes.items.map((r) => r.id)).toContain('item-1');
		expect(third.cursor).toBeGreaterThan(first.cursor);
	}, 30_000);
});

it('only grants membership for newly created lists', async () => {
	const h = await createTestDb();
	try {
		await seedListMember(h);
		const stranger = 'stranger';
		await h.db.insert(users).values({ id: stranger });
		const original = (await h.db.select().from(lists).where(eq(lists.id, LIST)))[0];
		const data = { id: original.id, name: original.name, slug: original.slug, created_at: original.createdAt.toISOString() };
		for (const type of ['INSERT', 'UPDATE'] as const) {
			const result = await processSyncBatch(h.db, stranger, [{ id: type, entity: 'list', type, data }]);
			expect(result.results[0].status).toBe('ignored');
			expect(result.changes.lists).toEqual([]);
		}
		const created = { ...data, id: 'new-list' };
		await processSyncBatch(h.db, stranger, [{ id: 'new', entity: 'list', type: 'INSERT', data: created }]);
		expect(await h.db.select().from(listUsers).where(eq(listUsers.userId, stranger)))
			.toEqual([{ listId: created.id, userId: stranger }]);
	} finally {
		await h.close();
	}
}, 30_000);

it('keeps one owner membership when concurrent creates are retried', async () => {
	const h = await createTestDb();
	try {
		await h.db.insert(users).values({ id: USER });
		const create: SyncOperation = {
			id: 'create-list', entity: 'list', type: 'INSERT',
			data: { id: LIST, name: 'Groceries', slug: 'groceries', created_at: new Date().toISOString() }
		};
		const results = await Promise.all([
			processSyncBatch(h.db, USER, [create]),
			processSyncBatch(h.db, USER, [create])
		]);
		expect(results.map(({ results }) => results[0].status)).toEqual(['success', 'success']);
		expect(await h.db.select().from(listUsers)).toEqual([{ listId: LIST, userId: USER }]);
	} finally {
		await h.close();
	}
}, 30_000);

it('syncs the latest list description and preserves it when older clients omit the field', async () => {
	const h = await createTestDb();
	try {
		await seedListMember(h);
		const operation = (id: string, description?: string): SyncOperation => ({
			id, entity: 'list', type: 'UPDATE', data: {
				id: LIST, slug: 'groceries', name: 'Groceries', description,
				created_at: '2026-01-01T00:00:00Z'
			}
		});
		const ordered = 'Produce, meat, bread, pantry, eggs, frozen';
		const update = await processSyncBatch(h.db, USER, [operation('first', 'First draft'), operation('second', ordered)]);
		expect(update.changes.lists).toContainEqual(expect.objectContaining({ id: LIST, description: ordered }));
		await processSyncBatch(h.db, USER, [operation('older-client')]);
		expect((await h.db.select().from(lists))[0].description).toBe(ordered);
		await processSyncBatch(h.db, USER, [operation('clear', '')]);
		expect((await h.db.select().from(lists))[0].description).toBe('');
	} finally {
		await h.close();
	}
}, 30_000);

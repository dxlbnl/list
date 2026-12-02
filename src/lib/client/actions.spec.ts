import { afterEach, expect, it, vi } from 'vitest';
import { AiProposalGroupConflict, decideAiProposal, getAiProposals } from './actions';
import { syncManager } from './sync.svelte';
import { world } from '$lib/test/fixtures';
import { listSchema } from '$lib/validations';

vi.mock('./sync.svelte', () => ({ syncManager: { pullDelta: vi.fn(async () => {}), applyProposalItems: vi.fn(async () => {}) } }));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

it('applies committed proposal items locally instead of requesting a second network round-trip', async () => {
	const list = world.generate(listSchema);
	const proposal = {
		id: 'proposal', listId: list.id, version: 1, status: 'pending',
		expiresAt: new Date(), items: [{ name: 'Milk', groupName: '' }]
	};
	const appliedItem = {
		id: 'item', listId: list.id, name: 'Milk', groupName: '', rank: 1,
		done: false, deletedAt: null, updatedAt: new Date()
	};
	const fetch = vi.fn()
		.mockResolvedValueOnce(Response.json({ proposals: [proposal] }))
		.mockResolvedValueOnce(Response.json({ ...proposal, version: 2, status: 'accepted', appliedItems: [appliedItem] }));
	vi.stubGlobal('fetch', fetch);
	await expect(getAiProposals(list.id)).resolves.toEqual([proposal]);
	await expect(decideAiProposal(list.id, proposal.id, { version: 1, decision: 'accepted' }))
		.resolves.toMatchObject({ status: 'accepted' });
	expect(syncManager.applyProposalItems).toHaveBeenCalledWith([appliedItem]);
	expect(syncManager.pullDelta).not.toHaveBeenCalled();
	expect(fetch).toHaveBeenCalledTimes(2);
});

it('returns replacement options without syncing when a group changed', async () => {
	vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
		Response.json({ code: 'GROUP_CHANGED', missingGroups: ['old'], groups: ['new'] }, { status: 409 })
	));
	await expect(decideAiProposal('list', 'proposal', { version: 1, decision: 'accepted' }))
		.rejects.toBeInstanceOf(AiProposalGroupConflict);
	expect(syncManager.pullDelta).not.toHaveBeenCalled();
});

it('confirms an accepted retry while the fallback sync is still in flight', async () => {
	const proposal = {
		id: 'proposal', listId: 'list', version: 2, status: 'accepted',
		expiresAt: new Date(), items: [{ name: 'Milk', groupName: '' }]
	};
	vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(proposal)));
	let finishSync!: () => void;
	const pendingSync = new Promise<void>((resolve) => { finishSync = resolve; });
	vi.mocked(syncManager.pullDelta).mockReturnValueOnce(pendingSync);
	try {
		await expect(decideAiProposal('list', 'proposal', { version: 1, decision: 'accepted' }))
			.resolves.toMatchObject({ status: 'accepted' });
		expect(syncManager.pullDelta).toHaveBeenCalledOnce();
	} finally {
		finishSync();
	}
});

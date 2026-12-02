import { beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import AiPanel from './AiPanel.svelte';
import { AiProposalConflict, AiProposalGroupConflict, decideAiProposal, getAiProposals } from '$lib/client/actions';
import { world } from '$lib/test/fixtures';
import { aiProposalSchema, listSchema } from '$lib/validations';
import '../../app.css';

vi.mock('$lib/client/actions', async (importOriginal) => ({
	...await importOriginal<typeof import('$lib/client/actions')>(),
	decideAiProposal: vi.fn(),
	getAiProposals: vi.fn()
}));
const list = world.generate(listSchema);
const proposal = aiProposalSchema.parse({
	id: 'proposal', listId: list.id, status: 'pending', version: 1, expiresAt: new Date(),
	items: [{ name: 'Melk', groupName: '' }, { name: 'Brood', groupName: 'Bakker' }]
});

beforeEach(() => {
	vi.resetAllMocks();
	vi.mocked(getAiProposals).mockResolvedValue([proposal]);
});

it('keeps initial background errors out of the list', async () => {
	vi.mocked(getAiProposals).mockRejectedValueOnce(new Error('Network failed'));
	render(AiPanel, { listId: list.id });
	await expect.poll(() => vi.mocked(getAiProposals).mock.calls.length).toBe(1);
	await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
});

it('groups the items and allows an explicit replacement on a small screen', async () => {
	vi.mocked(decideAiProposal).mockRejectedValueOnce(new AiProposalGroupConflict(['Bakker'], ['Markt']))
		.mockResolvedValueOnce({ ...proposal, status: 'accepted', version: 2 });
	await page.viewport(390, 844);
	render(AiPanel, { listId: list.id });
	const general = page.getByRole('heading', { name: 'General' });
	await expect.element(general).toBeVisible();
	await expect.element(page.getByRole('heading', { name: 'Bakker' })).toBeVisible();
	const accept = page.getByRole('button', { name: 'Apply 2 changes' });
	await accept.click();
	await expect.element(accept).toBeDisabled();
	await page.getByRole('combobox', { name: 'Bakker' }).selectOptions('Markt');
	await accept.click();
	expect(decideAiProposal).toHaveBeenLastCalledWith(list.id, proposal.id, {
		version: 1, decision: 'accepted', groupOverrides: [{ from: 'Bakker', to: 'Markt' }]
	});
	await expect.element(general).not.toBeInTheDocument();
});

it('refreshes a stale proposal and asks the member to review updated items', async () => {
	vi.mocked(decideAiProposal).mockRejectedValueOnce(new AiProposalConflict());
	vi.mocked(getAiProposals).mockResolvedValueOnce([proposal]).mockResolvedValueOnce([
		{ ...proposal, version: 2, items: [{ name: 'Havermelk', groupName: '' }] }
	]);
	render(AiPanel, { listId: list.id });
	await page.getByRole('button', { name: 'Apply 2 changes' }).click();
	await expect.element(page.getByText('Havermelk', { exact: true })).toBeVisible();
	await expect.element(page.getByRole('alert')).toHaveTextContent('The proposal updated while you were applying it.');
});

it('defers polling while hidden or busy and preserves proposal feedback on resume', async () => {
	const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
	const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
	const setPolling = vi.spyOn(window, 'setInterval');
	const clearPolling = vi.spyOn(window, 'clearInterval');
	let rejectAction!: (error: Error) => void;
	vi.mocked(decideAiProposal).mockReturnValue(new Promise((_, reject) => { rejectAction = reject; }));
	const { unmount } = render(AiPanel, { listId: list.id });
	try {
		const timerIndex = setPolling.mock.calls.findIndex(([, delay]) => delay === 5000);
		expect(timerIndex).toBeGreaterThanOrEqual(0);
		const poll = setPolling.mock.calls[timerIndex][0] as () => void;
		poll();
		expect(getAiProposals).not.toHaveBeenCalled();
		visibility.mockReturnValue('visible');
		document.dispatchEvent(new Event('visibilitychange'));
		await page.getByRole('button', { name: 'Apply 2 changes' }).click();
		await expect.element(page.getByRole('button', { name: 'Applying…' })).toBeDisabled();

		poll();
		online.mockReturnValue(false);
		document.dispatchEvent(new Event('visibilitychange'));
		online.mockReturnValue(true);
		window.dispatchEvent(new Event('online'));
		expect(getAiProposals).toHaveBeenCalledTimes(1);

		rejectAction(new Error('Could not accept this proposal.'));
		await expect.element(page.getByRole('alert')).toHaveTextContent('Could not accept this proposal.');
		await expect.poll(() => vi.mocked(getAiProposals).mock.calls.length).toBe(2);

		await unmount();
		expect(clearPolling).toHaveBeenCalledWith(setPolling.mock.results[timerIndex].value);
		window.dispatchEvent(new Event('online'));
		document.dispatchEvent(new Event('visibilitychange'));
		expect(getAiProposals).toHaveBeenCalledTimes(2);
	} finally {
		visibility.mockRestore();
		online.mockRestore();
		setPolling.mockRestore();
		clearPolling.mockRestore();
	}
});

it('shows a diff and previews the final order without applying it', async () => {
	const original = [{ id: 'bread', name: 'Bread', done: false, updatedSeq: 1 },
		{ id: 'shallots', name: 'Shallots', done: false, updatedSeq: 2 },
		{ id: 'potatoes', name: 'Potatoes', done: false, updatedSeq: 3 }];
	vi.mocked(getAiProposals).mockResolvedValue([{
		...proposal, version: 2, items: [],
		diff: {
			changes: [{ type: 'remove', itemId: 'shallots' }, { type: 'move', itemId: 'potatoes', afterItemId: null },
				{ type: 'add', name: 'Pears', groupName: '' }],
			groups: [{ name: '', before: original, after: [original[2], original[0], { id: 'pears', name: 'Pears', done: false }] }]
		}
	}]);
	await page.viewport(390, 844);
	render(AiPanel, { listId: list.id });
	await expect.element(page.getByText('Shallots', { exact: true })).toBeVisible();
	await expect.element(page.getByText('3 → 1', { exact: false })).toBeVisible();
	await page.getByRole('button', { name: 'After applying' }).click();
	await expect.element(page.getByText('Shallots', { exact: true })).not.toBeInTheDocument();
	expect(decideAiProposal).not.toHaveBeenCalled();

	await page.getByRole('button', { name: 'Changes', exact: true }).click();
	const removal = page.getByRole('button', { name: 'Remove Shallots' });
	await expect.element(removal.getByText('−', { exact: true })).toBeVisible();
	expect(removal.element().closest('li')?.querySelector('small')).toBeNull();
	await expect.element(removal.getByText('Shallots')).toHaveStyle({ textDecorationLine: 'line-through' });
	await removal.click();
	await expect.element(removal).toHaveAttribute('aria-pressed', 'false');
	await expect.element(removal.getByText('Shallots')).toHaveStyle({ textDecorationLine: 'none' });
	await removal.click();
	await expect.element(removal).toHaveAttribute('aria-pressed', 'true');
	await removal.click();
	await page.getByRole('button', { name: 'After applying' }).click();
	await expect.element(page.getByText('Shallots', { exact: true })).toBeVisible();
	vi.mocked(decideAiProposal).mockResolvedValue({ ...proposal, status: 'accepted', version: 3 });
	await page.getByRole('button', { name: 'Apply 2 changes' }).click();
	expect(decideAiProposal).toHaveBeenCalledWith(list.id, proposal.id, expect.objectContaining({
		version: 2, decision: 'accepted', excludedRemovalIds: ['shallots']
	}));
});

it('toggles additions, previews the selection and only applies selected items', async () => {
	vi.mocked(decideAiProposal).mockResolvedValue({ ...proposal, status: 'accepted', version: 2 });
	await page.viewport(390, 844);
	render(AiPanel, { listId: list.id });
	const milk = page.getByRole('button', { name: 'Add Melk' });
	const bread = page.getByRole('button', { name: 'Add Brood' });
	await expect.element(milk).toHaveAttribute('aria-pressed', 'true');
	await milk.click();
	await expect.element(milk).toHaveAttribute('aria-pressed', 'false');
	await expect.element(milk.getByText('Melk')).toHaveStyle({ textDecorationLine: 'line-through' });
	await bread.click();
	await expect.element(page.getByRole('button', { name: 'Apply 0 changes' })).toBeDisabled();
	await bread.click();
	await page.getByRole('button', { name: 'After applying' }).click();
	await expect.element(page.getByText('Melk', { exact: true })).not.toBeInTheDocument();
	await expect.element(page.getByText('Brood', { exact: true })).toBeVisible();
	await page.getByRole('button', { name: 'Apply 1 change' }).click();
	expect(decideAiProposal).toHaveBeenCalledWith(list.id, proposal.id, expect.objectContaining({
		version: 1, decision: 'accepted', excludedAdditionIds: ['proposal:addition:0']
	}));
});

it('refreshes the same card automatically and lets the member reject the revision', async () => {
	vi.mocked(getAiProposals).mockResolvedValueOnce([proposal]).mockResolvedValue([
		{ ...proposal, version: 2, items: [{ name: 'Oat milk', groupName: '' }] }
	]);
	vi.mocked(decideAiProposal).mockResolvedValue({ ...proposal, status: 'rejected', version: 3 });
	render(AiPanel, { listId: list.id, listName: 'Groceries' });
	await expect.element(page.getByText('Melk', { exact: true })).toBeVisible();
	const addition = page.getByRole('listitem').filter({ hasText: 'Melk' });
	await expect.element(addition.getByText('+', { exact: true })).toBeVisible();
	expect(addition.element().querySelector('small')).toBeNull();
	expect(addition.element().querySelector('.sr-only')?.textContent?.trim()).toBe('Add');
	await page.getByRole('button', { name: 'Add Melk' }).click();
	window.dispatchEvent(new Event('online'));
	await expect.element(page.getByText('Oat milk', { exact: true })).toBeVisible();
	await expect.element(page.getByText('Updated · v2')).toBeVisible();
	await expect.element(page.getByRole('button', { name: 'Apply 1 change' })).toBeEnabled();
	await expect.element(page.getByRole('button', { name: 'Review new version' })).not.toBeInTheDocument();
	await page.getByRole('button', { name: 'Reject' }).click();
	expect(decideAiProposal).toHaveBeenLastCalledWith(list.id, proposal.id, expect.objectContaining({ version: 2, decision: 'rejected' }));
});

it('allows rejection while polling and ignores the earlier response after rejection', async () => {
	let sendPoll!: (data: typeof proposal[]) => void;
	const polling = new Promise<typeof proposal[]>((resolve) => { sendPoll = resolve; });
	vi.mocked(getAiProposals).mockResolvedValueOnce([proposal]).mockReturnValueOnce(polling);
	vi.mocked(decideAiProposal).mockResolvedValue({ ...proposal, status: 'rejected', version: 2 });
	render(AiPanel, { listId: list.id });
	await expect.element(page.getByText('Melk', { exact: true })).toBeVisible();
	window.dispatchEvent(new Event('online'));
	let finishReject!: (result: typeof proposal) => void;
	vi.mocked(decideAiProposal).mockReturnValueOnce(new Promise((resolve) => { finishReject = resolve; }));
	await page.getByRole('button', { name: 'Reject' }).click();
	await expect.element(page.getByRole('button', { name: 'Rejecting…' })).toBeDisabled();
	finishReject({ ...proposal, status: 'rejected', version: 2 });
	await expect.element(page.getByText('Melk', { exact: true })).not.toBeInTheDocument();
	sendPoll([proposal]);
	await polling;
	await expect.element(page.getByText('Melk', { exact: true })).not.toBeInTheDocument();
});

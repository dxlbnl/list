<script lang="ts">
	import { onMount } from 'svelte';
	import { SvelteMap, SvelteSet } from 'svelte/reactivity';
	import { AiProposalConflict, AiProposalGroupConflict, AiProposalListConflict, decideAiProposal, getAiProposals } from '$lib/client/actions';
	import AiProposalDiff from './AiProposalDiff.svelte';
	import type { AiDecision, AiProposal, LocalItem, ProposalDiff } from '$lib/validations';
	import { legacyProposalAdditionId } from '$lib/proposal-additions';

	let { listId, listName, listItems = [] }: {
		listId: string; listName?: string; listItems?: LocalItem[]
	} = $props();
	let proposals = $state<AiProposal[]>([]);
	let message = $state('');
	const blockedVersions = new SvelteMap<string, number>();
	const excludedChanges = new SvelteMap<string, Set<string>>();
	const noExclusions = new Set<string>();
	let loadFailed = $state(false);
	let activeDecision = $state<{ id: string; decision: AiDecision['decision'] }>();
	const busy = $derived(activeDecision !== undefined);
	let refreshing = false;
	let decisionGeneration = 0;
	let resumeWhenIdle: (() => void) | undefined;
	let reassignment = $state<{ id: string; options: string[]; groups: { from: string; to?: string }[] }>();

	function displayDiff(proposal: AiProposal): ProposalDiff {
		if (proposal.diff) return proposal.diff;

		const choices = reassignment?.id === proposal.id
			? new Map(reassignment.groups.map(({ from, to }) => [from, to]))
			: undefined;
		const additions = proposal.items.map(({ name, groupName }) => ({
			type: 'add' as const, name, groupName: choices?.get(groupName) ?? groupName
		}));
		const groups = new SvelteMap<string, ProposalDiff['groups'][number]>();
		for (const [index, item] of additions.entries()) {
			let group = groups.get(item.groupName);
			if (!group) {
				const before = listItems.filter(({ groupName }) => groupName === item.groupName)
					.map(({ id, name, done }) => ({ id, name, done, updatedSeq: 0 }));
				group = { name: item.groupName, before, after: [...before] };
				groups.set(item.groupName, group);
			}
			group.after.push({ id: legacyProposalAdditionId(proposal.id, index), name: item.name, done: false });
		}
		return { changes: additions, groups: [...groups.keys()].sort().map((name) => groups.get(name)!) };
	}

	function showProposals(latest: AiProposal[]) {
		if (reassignment && !latest.some(({ id, version }) => id === reassignment?.id &&
			version === proposals.find((current) => current.id === id)?.version)) reassignment = undefined;
		for (const id of excludedChanges.keys()) {
			const version = proposals.find((proposal) => proposal.id === id)?.version;
			if (!latest.some((proposal) => proposal.id === id && proposal.version === version)) {
				excludedChanges.delete(id);
			}
		}
		for (const [id, blocked] of blockedVersions) {
			if (!latest.some((proposal) => proposal.id === id && proposal.version === blocked)) {
				blockedVersions.delete(id);
			}
		}
		proposals = latest;
	}

	function toggleChange(proposalId: string, itemId: string) {
		if (busy) return;
		const excluded = new SvelteSet(excludedChanges.get(proposalId));
		if (!excluded.delete(itemId)) excluded.add(itemId);
		excludedChanges.set(proposalId, excluded);
	}

	function relevantGroupReplacements(proposal: AiProposal, excluded: Set<string>) {
		if (reassignment?.id !== proposal.id) return [];
		const groups = new Set(proposal.items.flatMap(({ groupName }, index) =>
			excluded.has(legacyProposalAdditionId(proposal.id, index)) ? [] : [groupName]
		));
		return reassignment.groups.filter(({ from }) => groups.has(from));
	}

	async function refresh(background = false) {
		if (busy || refreshing) return;
		refreshing = true;
		const generation = decisionGeneration;
		if (!background) message = '';
		try {
			const latest = await getAiProposals(listId);
			if (generation === decisionGeneration) {
				showProposals(latest);
				loadFailed = false;
			}
		} catch {
			if (generation === decisionGeneration && (!background || proposals.length)) loadFailed = true;
		} finally {
			refreshing = false;
			resumeWhenIdle?.();
		}
	}

	async function decide(proposal: AiProposal, decision: AiDecision['decision']) {
		if (busy) return;
		decisionGeneration++;
		activeDecision = { id: proposal.id, decision };
		message = '';
		try {
			const excluded = decision === 'accepted' ? excludedChanges.get(proposal.id) ?? noExclusions : noExclusions;
			const removals = new Set(proposal.diff?.changes.flatMap((change) => change.type === 'remove' ? [change.itemId] : []));
			const excludedAdditionIds = [...excluded].filter((id) => !removals.has(id));
			const excludedRemovalIds = [...excluded].filter((id) => removals.has(id));
			const groupOverrides = decision === 'accepted' && reassignment?.id === proposal.id
				? relevantGroupReplacements(proposal, excluded).flatMap(({ from, to }) => to === undefined ? [] : [{ from, to }])
				: undefined;
			await decideAiProposal(listId, proposal.id, {
				version: proposal.version, decision, groupOverrides,
				...(excludedAdditionIds.length ? { excludedAdditionIds } : {}),
				...(excludedRemovalIds.length ? { excludedRemovalIds } : {})
			});
			showProposals(proposals.filter(({ id }) => id !== proposal.id));
			if (reassignment?.id === proposal.id) reassignment = undefined;
		} catch (cause) {
			if (cause instanceof AiProposalGroupConflict) {
				const previous = reassignment?.id === proposal.id ? reassignment.groups : [];
				const current = previous.filter(({ from, to }) =>
					!cause.missingGroups.includes(from) && (to === '' || (to && cause.groups.includes(to)))
				);
				reassignment = {
					id: proposal.id, options: cause.groups,
					groups: [...current, ...cause.missingGroups.map((from) => ({ from }))]
				};
			} else if (cause instanceof AiProposalListConflict) {
				blockedVersions.set(proposal.id, proposal.version);
			} else if (cause instanceof AiProposalConflict) {
				if (reassignment?.id === proposal.id) reassignment = undefined;
				try {
					showProposals(await getAiProposals(listId));
					message = proposals.some(({ id }) => id === proposal.id)
						? 'The proposal updated while you were applying it. Check the latest changes.'
						: 'This proposal was already reviewed or has expired.';
				} catch {
					message = 'Could not refresh the changed AI proposal.';
				}
			} else {
				message = cause instanceof Error ? cause.message : 'Could not review the AI proposal.';
			}
		} finally {
			activeDecision = undefined;
			resumeWhenIdle?.();
		}
	}

	onMount(() => {
		let queued = false;
		const canPoll = () => navigator.onLine && document.visibilityState === 'visible';
		const poll = () => {
			if (!canPoll() || busy || refreshing) return;
			queued = false;
			void refresh(true);
		};
		const resume = () => {
			if (!canPoll()) return;
			queued = true;
			poll();
		};
		resumeWhenIdle = () => { if (queued) poll(); };
		document.addEventListener('visibilitychange', resume);
		window.addEventListener('online', resume);
		poll();
		const timer = setInterval(poll, 5000);
		return () => {
			resumeWhenIdle = undefined;
			clearInterval(timer);
			document.removeEventListener('visibilitychange', resume);
			window.removeEventListener('online', resume);
		};
	});
</script>

{#if proposals.length || message || loadFailed}
	<section class="ai-proposals" aria-label="AI proposals">
		{#if proposals.length}<h2 class="mono small muted">AI proposals</h2>{/if}
		{#each proposals as proposal (proposal.id)}
			{@const replacements = reassignment?.id === proposal.id ? reassignment : undefined}
			{@const diff = displayDiff(proposal)}
			{@const excluded = excludedChanges.get(proposal.id) ?? noExclusions}
			{@const replacementGroups = relevantGroupReplacements(proposal, excluded)}
			{@const changeCount = diff.changes.length - excluded.size}
			<article class="ai-proposals-card" aria-busy={activeDecision?.id === proposal.id}>
				<div class="ai-proposals-title">
					<div>
						{#if listName}<p class="ai-proposals-listname mono tiny uppercase tracking-widest">{listName}</p>{/if}
						<h3>{diff.title ?? (proposal.diff ? 'Proposed list changes' : 'Proposed additions')}</h3>
					</div>
					<p class="small muted" aria-live="polite">{proposal.version > 1 ? `Updated · v${proposal.version}` : ''}</p>
				</div>
				<AiProposalDiff {diff} {excluded} disabled={busy} onToggleChange={(id) => toggleChange(proposal.id, id)} />

				{#if replacements && replacementGroups.length}
					<div class="ai-proposals-groups">
						<p class="small" role="alert">Some groups have changed. Choose where to add the affected items.</p>
						{#each replacementGroups as group (group.from)}
							<label class="small">
								<span>{group.from}</span>
								<select bind:value={group.to}>
									<option value={undefined} disabled>Choose a group</option>
									<option value="">General</option>
									{#each replacements.options as name (name)}<option value={name}>{name}</option>{/each}
								</select>
							</label>
						{/each}
					</div>
				{/if}
				{#if blockedVersions.get(proposal.id) === proposal.version}
					<p class="small" role="alert">The list changed after this proposal was prepared. Ask the agent to revise it before applying.</p>
				{/if}
				<footer class="ai-proposals-actions">
					<p class="tiny muted">Expires {proposal.expiresAt.toLocaleDateString()}</p>
					<div>
						<button class="btn-primary ai-proposals-secondary" disabled={busy} onclick={() => decide(proposal, 'rejected')}>{activeDecision?.id === proposal.id && activeDecision.decision === 'rejected' ? 'Rejecting…' : 'Reject'}</button>
						<button class="btn-primary" disabled={busy || !changeCount || blockedVersions.get(proposal.id) === proposal.version || replacementGroups.some(({ to }) => to === undefined)} onclick={() => decide(proposal, 'accepted')}>{activeDecision?.id === proposal.id && activeDecision.decision === 'accepted' ? 'Applying…' : `Apply ${changeCount} ${changeCount === 1 ? 'change' : 'changes'}`}</button>
					</div>
				</footer>

			</article>
		{/each}
		{#if message || loadFailed}
			<p class="small muted" role="alert">{message || 'Could not refresh AI proposals.'}</p>
			<button class="btn-primary ai-proposals-secondary" disabled={busy} onclick={() => refresh()}>Refresh</button>
		{/if}
	</section>
{/if}

<style>
	:global {
		.ai-proposals {
			display: flex;
			flex-direction: column;
			gap: var(--space-4);
			margin-bottom: var(--space-6);

			.ai-proposals-card { display: flex; flex-direction: column; gap: var(--space-4); background: var(--bg-1); border: 1px solid var(--border); border-radius: var(--radius-md); padding: var(--space-4); overflow-wrap: anywhere; }
			.ai-proposals-title { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: var(--space-2); }
			.ai-proposals-title h3 { font-size: 1.18rem; font-weight: 650; }
			.ai-proposals-listname { color: var(--fg-2); margin-bottom: var(--space-1); }
			.ai-proposals-actions { border-top: 1px solid var(--border); padding-top: var(--space-3); display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
			.ai-proposals-actions button { text-transform: none; letter-spacing: normal; font-family: inherit; }
			.ai-proposals-actions > div { margin-left: auto; display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-2); }
			.ai-proposals-groups { display: flex; flex-direction: column; gap: var(--space-3); }
			.ai-proposals-groups label { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); }
			.ai-proposals-groups select { max-width: 100%; color: var(--fg-1); background: var(--bg-0); }
			.ai-proposals-secondary { background: transparent; border-color: var(--border); color: var(--fg-2); }
		}
	}
</style>

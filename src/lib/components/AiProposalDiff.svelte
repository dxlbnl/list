<script lang="ts">
	import type { ProposalDiff } from '$lib/validations';

	let { diff }: { diff: ProposalDiff } = $props();
	let showResult = $state(false);
	const before = $derived(new Map(diff.groups.flatMap((group) =>
		group.before.map((item, index) => [item.id, { group: group.name, index }] as const)
	)));
	const finalIds = $derived(new Set(diff.groups.flatMap((group) => group.after.map(({ id }) => id))));
	const movedIds = $derived(new Set(diff.changes.flatMap((change) => change.type === 'move' ? [change.itemId] : [])));

	function groupLabel(name: string) {
		return name || 'General';
	}

	function rows(group: ProposalDiff['groups'][number]) {
		const result = group.after.map((item, index) => {
			const source = before.get(item.id);
			const kind = !source ? 'add' : movedIds.has(item.id) ? 'move' : 'same';
			const destination = index + 1;
			const detail = kind === 'add' ? 'Add' : kind === 'move' && source
				? source.group === group.name
					? `${source.index + 1} → ${destination}`
					: `${groupLabel(source.group)} ${source.index + 1} → ${destination}`
				: '';
			return { ...item, destination, kind, detail };
		});
		if (showResult) return result;
		const removed = group.before.filter(({ id }) => !finalIds.has(id));
		for (const item of removed) {
			const originalPosition = before.get(item.id)!.index;
			const next = group.before.slice(originalPosition + 1).find(({ id }) => group.after.some((row) => row.id === id));
			const index = next ? result.findIndex(({ id }) => id === next.id) : result.length;
			result.splice(index, 0, { ...item, destination: 0, kind: 'remove', detail: 'Remove' });
		}
		return result;
	}
</script>

<div class="proposal-diff">
	<div class="proposal-views" aria-label="Proposal view">
		<button type="button" class="btn-primary-ghost" aria-pressed={!showResult} onclick={() => (showResult = false)}>Changes</button>
		<button type="button" class="btn-primary-ghost" aria-pressed={showResult} onclick={() => (showResult = true)}>After applying</button>
	</div>
	{#each diff.groups as group (group.name)}
		<div>
			<h3 class="mono tiny uppercase tracking-widest">{groupLabel(group.name)}</h3>
			<ul>
				{#each rows(group) as row (row.id)}
					<li class:add={!showResult && row.kind === 'add'} class:remove={!showResult && row.kind === 'remove'}
						class:move={!showResult && row.kind === 'move'}>
						<span class="mono marker" aria-hidden="true">{showResult ? row.destination : { add: '+', remove: '−', move: '↕', same: '·' }[row.kind]}</span>
						<span class:checked={row.done}>{#if row.kind === 'remove'}<s>{row.name}</s>{:else}{row.name}{/if}</span>
						{#if !showResult && row.detail}
							<small>{#if row.kind === 'move'}<span class="sr-only">Move </span>{/if}{row.detail}</small>
						{/if}
					</li>
				{/each}
				{#if showResult && group.after.length === 0}<li class="small muted">No items after applying</li>{/if}
			</ul>
		</div>
	{/each}
</div>

<style>
	.proposal-diff { display: grid; gap: var(--space-4); }
	.proposal-views { display: flex; flex-wrap: wrap; gap: var(--space-2); }
	button[aria-pressed='true'] { background: var(--bg-2); border-color: var(--fg-2); }
	h3 { margin-bottom: var(--space-2); }
	ul { list-style: none; padding: 0; display: grid; gap: 2px; }
	li {
		display: grid; grid-template-columns: minmax(1.25rem, max-content) minmax(0, 1fr) max-content; align-items: baseline;
		gap: var(--space-2); padding: var(--space-2); border-radius: var(--radius-sm);
	}
	li small { color: var(--change, var(--fg-2)); }
	.marker { color: var(--change, var(--fg-2)); }
	.checked { text-decoration: line-through; }
	.add { --change: light-dark(#176346, #8ee4bc); }
	.remove { --change: light-dark(#9a2c3c, #ffa0aa); }
	.move { --change: light-dark(#344f94, #abc0ff); }
	.add, .remove, .move { background: color-mix(in srgb, var(--change) 11%, transparent); }
	.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
	@media (max-width: 400px) {
		li small { max-width: 8ch; overflow-wrap: anywhere; }
	}
</style>

<script lang="ts">
	import type { ProposalDiff } from '$lib/validations';
	import { restoreRemovedItems } from '$lib/proposal-selection';

	let { diff, excluded, disabled, onToggleChange }: {
		diff: ProposalDiff;
		excluded: ReadonlySet<string>;
		disabled: boolean;
		onToggleChange: (id: string) => void;
	} = $props();
	let showResult = $state(false);
	const before = $derived(new Map(diff.groups.flatMap((group) =>
		group.before.map((item, index) => [item.id, { group: group.name, index }] as const)
	)));
	const movedIds = $derived(new Set(diff.changes.flatMap((change) => change.type === 'move' ? [change.itemId] : [])));
	const removedIds = $derived(new Set(diff.changes.flatMap((change) => change.type === 'remove' ? [change.itemId] : [])));
	const keptIds = $derived(new Set([...excluded].filter((id) => removedIds.has(id))));

	function groupLabel(name: string) {
		return name || 'General';
	}

	function rows(group: ProposalDiff['groups'][number]) {
		const after = restoreRemovedItems(group, group.after.filter(({ id }) => !excluded.has(id)), keptIds);
		const positions = new Map(after.map(({ id }, index) => [id, index + 1]));
		const visible = showResult ? after : restoreRemovedItems(group, group.after, removedIds);
		return visible.map((item) => {
			const source = before.get(item.id);
			const kind = !source ? 'add' : !showResult && removedIds.has(item.id) ? 'remove' :
				movedIds.has(item.id) ? 'move' : 'same';
			const destination = positions.get(item.id) ?? 0;
			const detail = kind === 'move' && source
				? source.group === group.name
					? `${source.index + 1} → ${destination}`
					: `${groupLabel(source.group)} ${source.index + 1} → ${destination}`
				: '';
			const marker = kind === 'move' && source
				? source.group !== group.name ? '↔' : source.index + 1 <= destination ? '↓' : '↑'
				: kind === 'add' ? '+' : kind === 'remove' ? '−' : '·';
			return { ...item, destination, kind, detail, marker };
		});
	}
	function visibleRows(group: ProposalDiff['groups'][number]) {
		const all = rows(group);
		const visible = showResult || all.length <= 8 ? all : all.filter((row, index) =>
			row.kind !== 'same' || (index > 0 && all[index - 1].kind !== 'same') ||
			(index + 1 < all.length && all[index + 1].kind !== 'same')
		);
		return { rows: visible, hiddenCount: all.length - visible.length };
	}

</script>

<div class="proposal-diff">
	<div class="proposal-views" aria-label="Proposal view">
		<button type="button" class="btn-primary-ghost diff-view" aria-pressed={!showResult} onclick={() => (showResult = false)}>Changes</button>
		<button type="button" class="btn-primary-ghost diff-view" aria-pressed={showResult} onclick={() => (showResult = true)}>After applying</button>
	</div>
	{#each diff.groups as group (group.name)}
		{@const display = visibleRows(group)}
		<div>
			<h3 class="mono tiny uppercase tracking-widest">{groupLabel(group.name)}</h3>
			<ul>
				{#each display.rows as row (row.id)}
					<li class:add={!showResult && row.kind === 'add'} class:remove={!showResult && row.kind === 'remove'}
						class:excluded={!showResult && excluded.has(row.id)}
						class:move={!showResult && row.kind === 'move'}>
						{#if !showResult && (row.kind === 'add' || row.kind === 'remove')}
							<button type="button" class="change-toggle" aria-pressed={!excluded.has(row.id)} {disabled}
								onclick={() => onToggleChange(row.id)}>
								<span class="mono marker" aria-hidden="true">{row.marker}</span>
								<span class="sr-only">{row.kind === 'add' ? 'Add ' : 'Remove '}</span>
								<span class:checked={row.kind === 'add' ? excluded.has(row.id) : !excluded.has(row.id)}>{row.name}</span>
							</button>
						{:else}
							<span class="mono marker" aria-hidden="true">{showResult ? row.destination : row.marker}</span>
							<span class:checked={row.done}>{row.name}</span>
							{#if !showResult && row.detail}
								<small>{#if row.kind === 'move'}<span class="sr-only">Move </span>{/if}{row.detail}</small>
							{/if}
						{/if}
					</li>
				{/each}
				{#if showResult && display.rows.length === 0}<li class="small muted">No items after applying</li>{/if}
			</ul>
			{#if display.hiddenCount}<p class="tiny muted unchanged">{display.hiddenCount} unchanged {display.hiddenCount === 1 ? 'item' : 'items'}</p>{/if}
		</div>
	{/each}
</div>

<style>
	.proposal-diff { display: grid; gap: var(--space-4); }
	.proposal-views { display: flex; flex-wrap: wrap; gap: var(--space-2); }
	.diff-view { min-height: 36px; border: 1px solid var(--border); border-radius: var(--radius-md); padding: var(--space-2) var(--space-3); }
	.diff-view[aria-pressed='true'] { background: var(--bg-2); border-color: var(--fg-2); }
	h3 { margin-bottom: var(--space-2); }
	ul { list-style: none; padding: 0; display: grid; gap: 2px; }
	li, .change-toggle {
		display: grid; grid-template-columns: minmax(1.25rem, max-content) minmax(0, 1fr) max-content; align-items: baseline;
		gap: var(--space-2); padding: var(--space-2); min-height: 33px; border-radius: var(--radius-sm);
	}
	li small { color: var(--change, var(--fg-2)); }
	.marker { color: var(--change, var(--fg-2)); }
	.unchanged { margin-top: var(--space-2); }
	.checked { text-decoration: line-through; }
	.add { --change: light-dark(#176346, #8ee4bc); }
	.remove { --change: light-dark(#9a2c3c, #ffa0aa); }
	.move { --change: light-dark(#344f94, #abc0ff); }
	.add, .remove, .move { background: color-mix(in srgb, var(--change) 11%, transparent); }
	.add, .remove { display: block; padding: 0; }
	.change-toggle {
		width: 100%; min-height: 44px; border: 0; background: transparent; color: inherit;
		font: inherit; text-align: start; cursor: pointer;
	}
	.change-toggle:disabled { cursor: default; }
	.change-toggle:focus-visible { outline: 2px solid currentColor; outline-offset: -2px; }
	.excluded { --change: var(--fg-2); color: var(--fg-2); background: transparent; }
	.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
	@media (max-width: 400px) {
		li small { max-width: 8ch; overflow-wrap: anywhere; }
	}
</style>

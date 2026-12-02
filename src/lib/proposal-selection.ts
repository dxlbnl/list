import type { ProposalDiff } from '$lib/validations';

type DiffGroup = ProposalDiff['groups'][number];

export function restoreRemovedItems(
	group: DiffGroup, after: DiffGroup['after'], restoredIds: ReadonlySet<string>
) {
	if (!restoredIds.size) return after;
	const result = [...after];
	for (const [index, item] of group.before.entries()) {
		if (!restoredIds.has(item.id)) continue;
		// Restore relative to the original neighbors without changing their proposed order.
		const next = group.before.slice(index + 1).find(({ id }) => result.some((row) => row.id === id));
		const previous = next ? undefined :
			group.before.slice(0, index).reverse().find(({ id }) => result.some((row) => row.id === id));
		const insertAt = next ? result.findIndex(({ id }) => id === next.id) :
			previous ? result.findIndex(({ id }) => id === previous.id) + 1 : result.length;
		result.splice(insertAt, 0, item);
	}
	return result;
}

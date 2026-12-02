import { z } from 'zod';

/**
 * MASTER SCHEMAS
 * These define the source of truth for the entity shapes.
 */
export const itemSchema = z.object({
	id: z.string(),
	listId: z.string(),
	name: z.string(),
	groupName: z.string(),
	rank: z.number(),
	done: z.boolean(),
	deletedAt: z.coerce.date().nullable(),
	updatedAt: z.coerce.date(),
	isLocalOnly: z.boolean().optional(),
});

export const listDescriptionSchema = z.string().trim().max(2000);

export const listSchema = z.object({
	id: z.string(),
	slug: z.string(),
	name: z.string(),
	description: listDescriptionSchema.optional(),
	createdBy: z.string(),
	createdAt: z.coerce.date(),
	isLocalOnly: z.boolean().optional(),
});

// Types for the local database
export type LocalItem = z.infer<typeof itemSchema>;
export type LocalList = z.infer<typeof listSchema>;

// These represent the JSON-serialized versions of our local types (Dates are strings over the wire)
export type ApiItem = Omit<LocalItem, 'updatedAt' | 'deletedAt' | 'createdAt'> & {
	updatedAt: string;
	deletedAt: string | null;
	createdAt?: string; // Optional for partial returns
};
export type ApiList = Omit<LocalList, 'createdAt'> & {
	createdAt: string;
};

/**
 * DATABASE SHAPES (Postgres snake_case)
 * Full versions for Realtime and full-row operations.
 */
export const itemDatabaseSchema = itemSchema.transform((val) => ({
	id: val.id,
	list_id: val.listId,
	name: val.name,
	group_name: val.groupName,
	rank: val.rank,
	done: val.done,
	deleted_at: val.deletedAt ? new Date(val.deletedAt).toISOString() : null,
	updated_at: val.updatedAt ? new Date(val.updatedAt).toISOString() : new Date().toISOString()
}));

export const listDatabaseSchema = listSchema.transform((val) => ({
	id: val.id,
	slug: val.slug,
	name: val.name,
	description: val.description,
	created_by: val.createdBy,
	created_at: val.createdAt ? new Date(val.createdAt).toISOString() : new Date().toISOString()
}));

export type DatabaseItem = z.infer<typeof itemDatabaseSchema>;
export type DatabaseList = z.infer<typeof listDatabaseSchema>;

/**
 * SYNC SCHEMAS
 * Partial delta versions — types derived from DatabaseItem/DatabaseList so there's no duplication.
 */
type ItemSyncData = Partial<DatabaseItem> & Required<Pick<DatabaseItem, 'id' | 'updated_at'>>;
type ListSyncData = Partial<DatabaseList> & Required<Pick<DatabaseList, 'id'>>;

const itemSyncDataSchema = itemSchema.partial().extend({ id: z.string() }).transform((val): ItemSyncData => ({
	id: val.id,
	list_id: val.listId,
	name: val.name,
	group_name: val.groupName,
	rank: val.rank,
	done: val.done,
	deleted_at: val.deletedAt?.toISOString() ?? null,
	updated_at: val.updatedAt?.toISOString() ?? new Date().toISOString(),
}));

const listSyncDataSchema = listSchema.partial().extend({ id: z.string() }).transform((val): ListSyncData => ({
	id: val.id,
	slug: val.slug,
	name: val.name,
	description: val.description,
	created_by: val.createdBy,
	created_at: val.createdAt?.toISOString(),
}));

export const syncOperationSchema = z.discriminatedUnion('entity', [
	z.object({
		id: z.union([z.string(), z.number()]),
		entity: z.literal('item'),
		type: z.enum(['INSERT', 'UPDATE', 'DELETE']),
		data: itemSyncDataSchema,
		timestamp: z.number().optional()
	}),
	z.object({
		id: z.union([z.string(), z.number()]),
		entity: z.literal('list'),
		type: z.enum(['INSERT', 'UPDATE', 'DELETE']),
		data: listSyncDataSchema,
		timestamp: z.number().optional()
	})
]);

export const MAX_SYNC_OPERATIONS = 500;

export const syncRequestSchema = z.object({
	operations: z.array(syncOperationSchema).max(MAX_SYNC_OPERATIONS),
	clientId: z.string().optional(),
	cursor: z.number().optional()
});

export type SyncOperation = z.infer<typeof syncOperationSchema>;
export type ItemOperation = Extract<SyncOperation, { entity: 'item' }>;
export type ListOperation = Extract<SyncOperation, { entity: 'list' }>;

export type SyncOperationInput = z.input<typeof syncOperationSchema>;
export type ItemOperationInput = Extract<SyncOperationInput, { entity: 'item' }>;
export type ListOperationInput = Extract<SyncOperationInput, { entity: 'list' }>;

export const shareListRequestSchema = z.object({
	expiresAt: z.string().nullable().optional()
});

export const cloneSessionRequestSchema = z.object({});

// Agent input never controls list scope, entity IDs, status or expiry.
const aiItemSchema = z.object({
 name: z.string().trim().min(1).max(200),
 groupName: z.string().max(100).default('')
}).strict();
export const aiItemsSchema = z.array(aiItemSchema).min(1).max(50);
export const mcpProposalInputSchema = z.object({
 listId: z.string().min(1).max(128),
 items: aiItemsSchema,
 requestId: z.string().min(1).max(128).optional()
}).strict();
export type McpProposalInput = z.output<typeof mcpProposalInputSchema>;

export const mcpListCursorSchema = z.object({
 listId: z.string().min(1).max(128),
 id: z.string().min(1).max(128),
 rank: z.number()
}).strict();
export type McpListCursor = z.output<typeof mcpListCursorSchema>;
export const aiDecisionSchema = z.object({
 version: z.number().int().positive(),
 decision: z.enum(['accepted', 'rejected']),
 excludedAdditionIds: z.array(z.string().min(1).max(160)).max(50).optional(),
 excludedRemovalIds: z.array(z.string().min(1).max(128)).max(50).optional(),
 groupOverrides: z.array(z.object({
  from: z.string().min(1).max(100), to: z.string().max(100)
 }).strict()).max(50).optional()
}).strict();
export type AiDecision = z.output<typeof aiDecisionSchema>;
const changeId = z.string().min(1).max(128);
const targetGroup = z.string().max(100);
export const proposalChangesSchema = z.array(z.discriminatedUnion('type', [
	z.object({ type: z.literal('add'), name: z.string().trim().min(1).max(200), groupName: targetGroup.default(''), afterItemId: changeId.nullable().optional() }).strict(),
	z.object({ type: z.literal('remove'), itemId: changeId }).strict(),
	z.object({ type: z.literal('move'), itemId: changeId, groupName: targetGroup.optional(), afterItemId: changeId.nullable() }).strict()
])).min(1).max(50);
export type ProposalChange = z.output<typeof proposalChangesSchema>[number];

const proposalTitle = z.string().trim().min(1).max(100).optional();

export const mcpDiffInputSchema = z.object({
	listId: changeId, requestId: changeId.optional(), title: proposalTitle, changes: proposalChangesSchema
}).strict();
export const mcpUpdateProposalSchema = z.object({
	listId: changeId, proposalId: changeId, version: z.number().int().positive(), title: proposalTitle, changes: proposalChangesSchema
}).strict();
export type McpDiffInput = z.output<typeof mcpDiffInputSchema>;
export type McpUpdateProposal = z.output<typeof mcpUpdateProposalSchema>;

const diffItemSchema = z.object({
	id: z.string(), name: z.string(), done: z.boolean()
});
export const proposalDiffSchema = z.object({
	title: proposalTitle,
	changes: proposalChangesSchema,
	groups: z.array(z.object({
		name: z.string(),
		before: z.array(diffItemSchema.extend({ updatedSeq: z.number() })),
		after: z.array(diffItemSchema)
	}))
});
export type ProposalDiff = z.output<typeof proposalDiffSchema>;

export const aiProposalSchema = z.object({
 id: z.string(), listId: z.string(), items: z.array(aiItemSchema).max(50),
 diff: proposalDiffSchema.nullable().optional(),
 version: z.number().int().positive(),
 status: z.enum(['pending', 'accepted', 'rejected', 'expired']),
 expiresAt: z.coerce.date()
});
export type AiProposal = z.infer<typeof aiProposalSchema>;
export const aiDecisionResultSchema = aiProposalSchema.extend({
	appliedItems: z.array(itemSchema).optional()
});

export const aiListStateSchema = z.object({
 proposals: z.array(aiProposalSchema)
});

const mcpListSummarySchema = z.object({ id: z.string(), name: z.string() });
export const mcpListsOutputSchema = z.object({
	lists: z.array(mcpListSummarySchema),
	nextCursor: z.string().nullable()
});

export const mcpContextOutputSchema = z.object({
	list: mcpListSummarySchema.extend({ description: z.string() }),
	groups: z.array(z.string()),
	items: z.array(z.object({ id: z.string(), name: z.string(), groupName: z.string(), done: z.boolean() })),
	nextCursor: mcpListCursorSchema.nullable()
});

export const mcpProposalOutputSchema = z.object({
	proposalId: z.string(),
	listId: z.string(),
	status: aiProposalSchema.shape.status,
	itemCount: z.number().int(),
	expiresAt: z.iso.datetime()
});

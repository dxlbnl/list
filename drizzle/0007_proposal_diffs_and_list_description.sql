ALTER TABLE "ai_proposals" ADD COLUMN "diff" jsonb;--> statement-breakpoint
ALTER TABLE "lists" ADD COLUMN "description" text DEFAULT '' NOT NULL;
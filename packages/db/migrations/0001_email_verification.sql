ALTER TABLE "users" ADD COLUMN "email_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "pending_email" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "email_code_hash" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "email_code_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "email_code_sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "email_code_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Members who signed up before email codes existed count as confirmed.
UPDATE "users" SET "email_verified_at" = "onboarded_at" WHERE "onboarded_at" IS NOT NULL AND "email" IS NOT NULL;

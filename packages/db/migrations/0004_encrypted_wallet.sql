ALTER TABLE "users" ADD COLUMN "wallet_ciphertext" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "wallet_lookup_hash" text;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_wallet_lookup_hash_unique" UNIQUE("wallet_lookup_hash");
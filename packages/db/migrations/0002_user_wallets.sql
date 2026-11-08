ALTER TABLE "users" ADD COLUMN "turnkey_sub_organization_id" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "turnkey_wallet_id" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "wallet_address" text;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_turnkey_sub_organization_id_unique" UNIQUE("turnkey_sub_organization_id");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_turnkey_wallet_id_unique" UNIQUE("turnkey_wallet_id");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_wallet_address_unique" UNIQUE("wallet_address");
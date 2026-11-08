ALTER TABLE "users" DROP CONSTRAINT "users_turnkey_sub_organization_id_unique";--> statement-breakpoint
ALTER TABLE "users" DROP CONSTRAINT "users_turnkey_wallet_id_unique";--> statement-breakpoint
ALTER TABLE "users" DROP CONSTRAINT "users_wallet_address_unique";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "turnkey_sub_organization_id";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "turnkey_wallet_id";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "wallet_address";
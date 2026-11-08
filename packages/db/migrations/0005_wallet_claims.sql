CREATE TABLE "wallet_claims" (
	"x_user_id" text PRIMARY KEY NOT NULL,
	"claimed_at" timestamp with time zone DEFAULT now() NOT NULL
);

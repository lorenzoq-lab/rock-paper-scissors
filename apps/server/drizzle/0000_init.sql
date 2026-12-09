CREATE TYPE "public"."avatar" AS ENUM('circle', 'triangle', 'square');--> statement-breakpoint
CREATE TYPE "public"."card" AS ENUM('rock', 'paper', 'scissors');--> statement-breakpoint
CREATE TYPE "public"."lobby_status" AS ENUM('open', 'closed');--> statement-breakpoint
CREATE TYPE "public"."match_end_reason" AS ENUM('hearts', 'forfeit_afk', 'void_crash');--> statement-breakpoint
CREATE TYPE "public"."match_source" AS ENUM('queue', 'lobby_challenge');--> statement-breakpoint
CREATE TYPE "public"."match_status" AS ENUM('pending', 'active', 'completed', 'voided');--> statement-breakpoint
CREATE TYPE "public"."txn_kind" AS ENUM('signup_bonus', 'wager_hold', 'payout', 'refund');--> statement-breakpoint
CREATE TABLE "ledger_entries" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"txn_id" uuid NOT NULL,
	"account" text NOT NULL,
	"amount_cents" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledger_entries_amount_nonzero" CHECK ("ledger_entries"."amount_cents" <> 0)
);
--> statement-breakpoint
CREATE TABLE "ledger_txns" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" "txn_kind" NOT NULL,
	"idempotency_key" text NOT NULL,
	"match_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledger_txns_idempotency_key_uq" UNIQUE("idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "lobbies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"host_id" uuid NOT NULL,
	"max_players" integer DEFAULT 8 NOT NULL,
	"default_hearts" integer DEFAULT 3 NOT NULL,
	"status" "lobby_status" DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lobbies_slug_uq" UNIQUE("slug"),
	CONSTRAINT "lobbies_max_players_range" CHECK ("lobbies"."max_players" BETWEEN 2 AND 8),
	CONSTRAINT "lobbies_default_hearts_range" CHECK ("lobbies"."default_hearts" BETWEEN 3 AND 5)
);
--> statement-breakpoint
CREATE TABLE "match_players" (
	"match_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"seat" smallint NOT NULL,
	"hearts_left" integer NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	CONSTRAINT "match_players_match_id_user_id_pk" PRIMARY KEY("match_id","user_id"),
	CONSTRAINT "match_players_seat_uq" UNIQUE("match_id","seat"),
	CONSTRAINT "match_players_seat_valid" CHECK ("match_players"."seat" IN (1, 2)),
	CONSTRAINT "match_players_hearts_nonnegative" CHECK ("match_players"."hearts_left" >= 0)
);
--> statement-breakpoint
CREATE TABLE "match_rounds" (
	"match_id" uuid NOT NULL,
	"round_no" integer NOT NULL,
	"card_p1" "card" NOT NULL,
	"card_p2" "card" NOT NULL,
	"auto_picked_p1" boolean DEFAULT false NOT NULL,
	"auto_picked_p2" boolean DEFAULT false NOT NULL,
	"loser_seat" smallint,
	"resolved_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "match_rounds_match_id_round_no_pk" PRIMARY KEY("match_id","round_no"),
	CONSTRAINT "match_rounds_loser_seat_valid" CHECK ("match_rounds"."loser_seat" IS NULL OR "match_rounds"."loser_seat" IN (1, 2))
);
--> statement-breakpoint
CREATE TABLE "matches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source" "match_source" NOT NULL,
	"lobby_id" uuid,
	"wager_cents" bigint NOT NULL,
	"pot_cents" bigint NOT NULL,
	"hearts" integer NOT NULL,
	"round_ms" integer DEFAULT 10000 NOT NULL,
	"status" "match_status" DEFAULT 'pending' NOT NULL,
	"winner_id" uuid,
	"end_reason" "match_end_reason",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	CONSTRAINT "matches_wager_positive" CHECK ("matches"."wager_cents" > 0),
	CONSTRAINT "matches_pot_is_two_wagers" CHECK ("matches"."pot_cents" = "matches"."wager_cents" * 2),
	CONSTRAINT "matches_hearts_range" CHECK ("matches"."hearts" BETWEEN 3 AND 5)
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"username" text NOT NULL,
	"password_hash" text NOT NULL,
	"avatar" "avatar" DEFAULT 'circle' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "wallets" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"balance_cents" bigint DEFAULT 0 NOT NULL,
	"currency" text DEFAULT 'FAKE_USD' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wallets_balance_nonnegative" CHECK ("wallets"."balance_cents" >= 0)
);
--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_txn_id_ledger_txns_id_fk" FOREIGN KEY ("txn_id") REFERENCES "public"."ledger_txns"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_txns" ADD CONSTRAINT "ledger_txns_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lobbies" ADD CONSTRAINT "lobbies_host_id_users_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "match_players" ADD CONSTRAINT "match_players_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "match_players" ADD CONSTRAINT "match_players_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "match_rounds" ADD CONSTRAINT "match_rounds_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "matches" ADD CONSTRAINT "matches_lobby_id_lobbies_id_fk" FOREIGN KEY ("lobby_id") REFERENCES "public"."lobbies"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "matches" ADD CONSTRAINT "matches_winner_id_users_id_fk" FOREIGN KEY ("winner_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallets" ADD CONSTRAINT "wallets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ledger_entries_txn_idx" ON "ledger_entries" USING btree ("txn_id");--> statement-breakpoint
CREATE INDEX "ledger_entries_account_idx" ON "ledger_entries" USING btree ("account");--> statement-breakpoint
CREATE INDEX "ledger_txns_match_idx" ON "ledger_txns" USING btree ("match_id");--> statement-breakpoint
CREATE UNIQUE INDEX "match_players_one_active_per_user" ON "match_players" USING btree ("user_id") WHERE "match_players"."is_active";--> statement-breakpoint
CREATE INDEX "matches_status_idx" ON "matches" USING btree ("status");--> statement-breakpoint
CREATE INDEX "sessions_user_idx" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "users_username_lower_uq" ON "users" USING btree (lower("username"));
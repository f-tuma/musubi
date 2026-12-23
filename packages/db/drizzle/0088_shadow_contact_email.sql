ALTER TABLE "calendar_invites" ADD COLUMN "created_by" text;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "contact_email" text;--> statement-breakpoint
ALTER TABLE "calendar_invites" ADD CONSTRAINT "calendar_invites_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- A shadow row with a verified address, a linked provider account or a session
-- becomes a local account. Its home server stays as the mark that the account is
-- not finished: nobody signs in to it until finishMemberConversions has removed
-- what was set up while it was a shadow, and the mark.
UPDATE "user" SET "is_external" = false, "home_server" = coalesce("home_server", '')
WHERE "is_external" AND ("email_verified"
	OR EXISTS (SELECT 1 FROM "account" WHERE "account"."user_id" = "user"."id")
	OR EXISTS (SELECT 1 FROM "session" WHERE "session"."user_id" = "user"."id"));--> statement-breakpoint
-- Every other shadow row gets a generated sign-in address. When any row already
-- holds the usual one, a random part keeps the new address unique. The previous
-- address stays as contact data unless it was generated, is on the reserved domain
-- or belongs to a local account.
UPDATE "user" SET
	"contact_email" = CASE WHEN starts_with("email", 'federated+' || substr("id", 5, 8) || '@')
		OR lower("email") LIKE '%@federated.invalid'
		OR EXISTS (SELECT 1 FROM "user" "local" WHERE NOT "local"."is_external" AND lower("local"."email") = lower("user"."email"))
		THEN NULL ELSE "email" END,
	"email" = "id" || CASE WHEN EXISTS (SELECT 1 FROM "user" "holder" WHERE "holder"."email" = "user"."id" || '@federated.invalid')
		THEN '.' || replace(gen_random_uuid()::text, '-', '') ELSE '' END || '@federated.invalid'
WHERE "is_external";--> statement-breakpoint
ALTER TABLE "user" ADD CONSTRAINT "user_external_email_check" CHECK (not "user"."is_external" or (starts_with("user"."email", "user"."id") and "user"."email" like '%@federated.invalid'));--> statement-breakpoint
-- Removing an event looks up its mirrors by event. Last, because the build keeps
-- writes to the table waiting until the migration is over.
CREATE INDEX "external_events_event_idx" ON "external_events" USING btree ("event_id");

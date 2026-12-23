CREATE TABLE "event_mutations" (
	"actor_id" text NOT NULL,
	"mutation_id" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"result" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "event_mutations_actor_id_mutation_id_pk" PRIMARY KEY("actor_id","mutation_id")
);
--> statement-breakpoint
ALTER TABLE "event_mutations" ADD CONSTRAINT "event_mutations_actor_id_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "event_mutations_created_at_idx" ON "event_mutations" USING btree ("created_at");
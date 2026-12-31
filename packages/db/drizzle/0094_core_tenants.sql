CREATE TABLE "core_links" (
	"tenant_id" text NOT NULL,
	"core_id" text NOT NULL,
	"kind" text NOT NULL,
	"musubi_id" uuid NOT NULL,
	CONSTRAINT "core_links_tenant_id_core_id_pk" PRIMARY KEY("tenant_id","core_id"),
	CONSTRAINT "core_links_kind_check" CHECK ("core_links"."kind" in ('calendar', 'event', 'task', 'contact'))
);
--> statement-breakpoint
CREATE TABLE "core_tenants" (
	"tenant_id" text PRIMARY KEY NOT NULL,
	"user_id" text,
	"sealed_key" text,
	"feed_cursor" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "core_tenants_user_id_unique" UNIQUE("user_id")
);
--> statement-breakpoint
ALTER TABLE "core_links" ADD CONSTRAINT "core_links_tenant_id_core_tenants_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."core_tenants"("tenant_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core_tenants" ADD CONSTRAINT "core_tenants_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "core_links_musubi_idx" ON "core_links" USING btree ("musubi_id","kind","tenant_id");
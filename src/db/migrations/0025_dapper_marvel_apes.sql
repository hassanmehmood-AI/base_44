CREATE TABLE "zadarma_extension_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"extension_id" uuid NOT NULL,
	"sip_extension" text,
	"action" text NOT NULL,
	"from_status" text,
	"to_status" text NOT NULL,
	"from_user_id" uuid,
	"to_user_id" uuid,
	"from_company_id" uuid,
	"to_company_id" uuid,
	"actor_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "zadarma_extension_events" ADD CONSTRAINT "zadarma_extension_events_extension_id_zadarma_extensions_id_fk" FOREIGN KEY ("extension_id") REFERENCES "public"."zadarma_extensions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "zadarma_extension_events" ADD CONSTRAINT "zadarma_extension_events_from_user_id_users_id_fk" FOREIGN KEY ("from_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "zadarma_extension_events" ADD CONSTRAINT "zadarma_extension_events_to_user_id_users_id_fk" FOREIGN KEY ("to_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "zadarma_extension_events" ADD CONSTRAINT "zadarma_extension_events_from_company_id_companies_id_fk" FOREIGN KEY ("from_company_id") REFERENCES "public"."companies"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "zadarma_extension_events" ADD CONSTRAINT "zadarma_extension_events_to_company_id_companies_id_fk" FOREIGN KEY ("to_company_id") REFERENCES "public"."companies"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "zadarma_extension_events" ADD CONSTRAINT "zadarma_extension_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "zadarma_extension_events_extension_created_idx" ON "zadarma_extension_events" USING btree ("extension_id","created_at");
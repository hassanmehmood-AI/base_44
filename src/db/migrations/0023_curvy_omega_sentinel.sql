CREATE TABLE "meta_ads_campaign_assignments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"manager_user_id" uuid NOT NULL,
	"meta_campaign_id" text NOT NULL,
	"meta_campaign_name" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "meta_ads_campaign_assignments" ADD CONSTRAINT "meta_ads_campaign_assignments_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meta_ads_campaign_assignments" ADD CONSTRAINT "meta_ads_campaign_assignments_manager_user_id_users_id_fk" FOREIGN KEY ("manager_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meta_ads_campaign_assignments" ADD CONSTRAINT "meta_ads_campaign_assignments_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "meta_ads_assignments_company_campaign_idx" ON "meta_ads_campaign_assignments" USING btree ("company_id","meta_campaign_id");--> statement-breakpoint
CREATE INDEX "meta_ads_assignments_manager_idx" ON "meta_ads_campaign_assignments" USING btree ("manager_user_id");
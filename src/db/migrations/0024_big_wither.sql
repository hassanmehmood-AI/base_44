CREATE TABLE "company_manager_round_robin_cursors" (
	"company_id" uuid PRIMARY KEY NOT NULL,
	"last_assigned_manager_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "manager_direct_message_opt_ins" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"manager_user_id" uuid NOT NULL,
	"company_id" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "company_manager_round_robin_cursors" ADD CONSTRAINT "company_manager_round_robin_cursors_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_manager_round_robin_cursors" ADD CONSTRAINT "company_manager_round_robin_cursors_last_assigned_manager_id_users_id_fk" FOREIGN KEY ("last_assigned_manager_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manager_direct_message_opt_ins" ADD CONSTRAINT "manager_direct_message_opt_ins_manager_user_id_users_id_fk" FOREIGN KEY ("manager_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manager_direct_message_opt_ins" ADD CONSTRAINT "manager_direct_message_opt_ins_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manager_direct_message_opt_ins" ADD CONSTRAINT "manager_direct_message_opt_ins_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "manager_direct_message_optins_manager_company_idx" ON "manager_direct_message_opt_ins" USING btree ("manager_user_id","company_id");--> statement-breakpoint
CREATE INDEX "manager_direct_message_optins_company_idx" ON "manager_direct_message_opt_ins" USING btree ("company_id");
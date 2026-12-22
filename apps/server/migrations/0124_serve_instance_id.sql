ALTER TABLE "cogmo_instances" ADD COLUMN "serve_instance_id" uuid;--> statement-breakpoint
-- Each existing instance was one Cogmo process, a serve or a CLI, so each gets the id of a process of its own.
UPDATE "cogmo_instances" SET "serve_instance_id" = uuidv7();--> statement-breakpoint
-- The row behind each of those ids, created when its instance was.
INSERT INTO "serve_instances" ("id", "created_at") SELECT "serve_instance_id", "created_at" FROM "cogmo_instances";--> statement-breakpoint
ALTER TABLE "cogmo_instances" ALTER COLUMN "serve_instance_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "cogmo_instances" ADD CONSTRAINT "cogmo_instances_serve_instance_id_serve_instances_id_fk" FOREIGN KEY ("serve_instance_id") REFERENCES "public"."serve_instances"("id") ON DELETE no action ON UPDATE no action;

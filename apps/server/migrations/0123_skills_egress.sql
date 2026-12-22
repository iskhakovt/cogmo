CREATE TYPE "public"."egress_listener_failure" AS ENUM('ca_unavailable', 'start_failed', 'probe_failed');--> statement-breakpoint
CREATE TYPE "public"."egress_listener_status" AS ENUM('starting', 'listening', 'failed', 'stopped');--> statement-breakpoint
CREATE TYPE "public"."egress_ca_status" AS ENUM('active', 'retiring', 'retired');--> statement-breakpoint
CREATE TYPE "public"."skill_egress_class" AS ENUM('run');--> statement-breakpoint
CREATE TYPE "public"."skill_egress_failure_reason" AS ENUM('host_not_allowed', 'blocked_address', 'credential_revoked', 'not_http', 'too_large', 'over_limit', 'timeout', 'upstream_error', 'client_aborted', 'process_lost');--> statement-breakpoint
CREATE TYPE "public"."skill_egress_outcome" AS ENUM('pending', 'forwarded', 'shadowed', 'denied', 'failed');--> statement-breakpoint
CREATE TABLE "serve_heartbeats" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"instance_id" uuid NOT NULL,
	"egress_listener" "egress_listener_status" NOT NULL,
	"failure" "egress_listener_failure",
	"heartbeat_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "serve_heartbeats_instance_id_unique" UNIQUE("instance_id"),
	CONSTRAINT "chk_serve_heartbeats_failure" CHECK (("serve_heartbeats"."egress_listener" = 'failed') = ("serve_heartbeats"."failure" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "serve_instances" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "egress_ca_generations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"generation" integer NOT NULL,
	"status" "egress_ca_status" NOT NULL,
	"secret_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "egress_ca_generations_generation_unique" UNIQUE("generation"),
	CONSTRAINT "egress_ca_generations_secret_name_unique" UNIQUE("secret_name")
);
--> statement-breakpoint
CREATE TABLE "skill_egress" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"run_id" uuid NOT NULL,
	"credential_class" "skill_egress_class" NOT NULL,
	"method" text NOT NULL,
	"origin" text NOT NULL,
	"path" text NOT NULL,
	"request_bytes" integer NOT NULL,
	"response_bytes" integer,
	"status" integer,
	"outcome" "skill_egress_outcome" NOT NULL,
	"failure_reason" "skill_egress_failure_reason",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_skill_egress_failure_reason" CHECK (("skill_egress"."outcome" IN ('denied', 'failed')) = ("skill_egress"."failure_reason" IS NOT NULL)),
	CONSTRAINT "chk_skill_egress_response" CHECK (("skill_egress"."outcome" <> 'pending' OR ("skill_egress"."status" IS NULL AND "skill_egress"."response_bytes" IS NULL)) AND ("skill_egress"."outcome" NOT IN ('forwarded', 'shadowed') OR ("skill_egress"."status" IS NOT NULL AND "skill_egress"."response_bytes" IS NOT NULL)))
);
--> statement-breakpoint
ALTER TABLE "serve_heartbeats" ADD CONSTRAINT "serve_heartbeats_instance_id_serve_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."serve_instances"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skill_egress" ADD CONSTRAINT "skill_egress_run_id_skill_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."skill_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_egress_ca_generations_active" ON "egress_ca_generations" USING btree ("status") WHERE status = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "uq_egress_ca_generations_retiring" ON "egress_ca_generations" USING btree ("status") WHERE status = 'retiring';--> statement-breakpoint
CREATE INDEX "idx_skill_egress_run_id" ON "skill_egress" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "idx_skill_egress_pending" ON "skill_egress" USING btree ("id") WHERE outcome = 'pending';
CREATE TYPE "public"."cutover_kind" AS ENUM('inngest_to_temporal');--> statement-breakpoint
CREATE TYPE "public"."cutover_status" AS ENUM('rearming', 'done');--> statement-breakpoint
CREATE TABLE "orchestration_cutovers" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"kind" "cutover_kind" NOT NULL,
	"status" "cutover_status" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_orchestration_cutovers_kind" UNIQUE("kind")
);

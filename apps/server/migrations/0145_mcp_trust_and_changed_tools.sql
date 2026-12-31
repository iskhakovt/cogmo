ALTER TABLE "mcp_server_tools" ADD COLUMN "approved_snapshot" jsonb;--> statement-breakpoint
ALTER TABLE "mcp_servers" ADD COLUMN "trusted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "mcp_server_tools" ADD CONSTRAINT "chk_mcp_server_tool_approved_snapshot" CHECK ("mcp_server_tools"."approval_status" <> 'approved' OR "mcp_server_tools"."approved_snapshot" IS NULL);
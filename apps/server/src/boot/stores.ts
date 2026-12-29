/**
 * The Drizzle stores every stage reads through. Stateless query objects, so
 * one set serves the whole process. The secrets store is built apart: it needs
 * the master key.
 */

import { DrizzleCodingStore } from "../agent/coding/store/index.js";
import { DrizzleModelCatalogStore } from "../agent/model-catalog/store/index.js";
import { DrizzlePipelineRunStore, DrizzlePipelineStore } from "../agent/pipeline/store/index.js";
import { DrizzleStageRunStore } from "../agent/pipeline/store/stage-runs.js";
import { DrizzleAgentStore } from "../agent/store/index.js";
import { DrizzleConnectorStore } from "../connector/store/index.js";
import { DrizzleMcpStore } from "../mcp/store/index.js";
import { DrizzleSandboxStore } from "../sandbox/store/index.js";
import { DrizzleServeStore } from "../serve/store/index.js";
import { DrizzleSkillDraftStore } from "../skills/store/drafts.js";
import { DrizzleSkillEgressStore } from "../skills/store/egress.js";
import { DrizzleSkillStore } from "../skills/store/index.js";
import { DrizzleSkillRunMessageStore } from "../skills/store/run-messages.js";
import { DrizzleOwedEventStore } from "../temporal/store/index.js";
import { DrizzleTransportStore } from "../transport/store/index.js";
import { DrizzleWebSessionStore } from "../web/store/index.js";

export interface Stores {
  agentStore: DrizzleAgentStore;
  transportStore: DrizzleTransportStore;
  sandboxStore: DrizzleSandboxStore;
  codingStore: DrizzleCodingStore;
  modelCatalogStore: DrizzleModelCatalogStore;
  pipelineStore: DrizzlePipelineStore;
  pipelineRunStore: DrizzlePipelineRunStore;
  stageRunStore: DrizzleStageRunStore;
  mcpStore: DrizzleMcpStore;
  skillStore: DrizzleSkillStore;
  skillDraftStore: DrizzleSkillDraftStore;
  skillRunMessageStore: DrizzleSkillRunMessageStore;
  skillEgressStore: DrizzleSkillEgressStore;
  serveStore: DrizzleServeStore;
  webSessionStore: DrizzleWebSessionStore;
  connectorStore: DrizzleConnectorStore;
  owedEventStore: DrizzleOwedEventStore;
}

export function createStores(): Stores {
  return {
    agentStore: new DrizzleAgentStore(),
    transportStore: new DrizzleTransportStore(),
    sandboxStore: new DrizzleSandboxStore(),
    codingStore: new DrizzleCodingStore(),
    modelCatalogStore: new DrizzleModelCatalogStore(),
    pipelineStore: new DrizzlePipelineStore(),
    pipelineRunStore: new DrizzlePipelineRunStore(),
    stageRunStore: new DrizzleStageRunStore(),
    mcpStore: new DrizzleMcpStore(),
    skillStore: new DrizzleSkillStore(),
    skillDraftStore: new DrizzleSkillDraftStore(),
    skillRunMessageStore: new DrizzleSkillRunMessageStore(),
    skillEgressStore: new DrizzleSkillEgressStore(),
    serveStore: new DrizzleServeStore(),
    webSessionStore: new DrizzleWebSessionStore(),
    connectorStore: new DrizzleConnectorStore(),
    owedEventStore: new DrizzleOwedEventStore(),
  };
}

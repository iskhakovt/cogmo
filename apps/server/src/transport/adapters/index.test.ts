import { expect, it } from "vitest";
import { adapterModules } from "./index.js";

it("names the channels that show a question, which a pipeline with checkpoints needs one of", () => {
  const shown = adapterModules.filter((module) => module.questions === true);
  expect(shown.map((module) => module.channelType).toSorted()).toEqual(["telegram", "web"]);
});

import { expect, it } from "vitest";
import { inActivity } from "../test/activity-context.js";
import { activityKey } from "./activity-key.js";

it("is the activity's, the same for each of its attempts and no other's", async () => {
  const key = (id: string) => inActivity(id, async () => activityKey());

  expect(await key("1")).toBe("workflow:run:1");
  expect(await key("1")).toBe(await key("1"));
  expect(await key("2")).not.toBe(await key("1"));
});

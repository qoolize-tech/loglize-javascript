import { test } from "node:test";
import assert from "node:assert/strict";
import { replayIntegration } from "../src/index";

test("off outside a browser: events pass through untouched", async () => {
  const i = replayIntegration();
  assert.equal(i.name, "Replay");
  const ev = { event_id: "a".repeat(32), message: "x" };
  const out = await i.processEvent!(ev as never, {}, undefined as never);
  assert.deepEqual(out, ev);
});

import assert from "node:assert/strict";
import test from "node:test";
import { parseField } from "../src/controllers/attach-events.js";

test("blank optional number fields stay undefined instead of becoming 0", () => {
  assert.equal(parseField({ type: "number" }, ""), undefined);
  assert.equal(parseField({ type: "number" }, "   "), undefined);
  assert.equal(parseField({ type: "number" }, "abc"), undefined);
  assert.equal(parseField({ type: "number" }, "25"), 25);
  assert.equal(parseField({ type: "number" }, "0"), 0);
});

test("boolean and text fields keep their existing parsing", () => {
  assert.equal(parseField({ type: "boolean" }, "true"), true);
  assert.equal(parseField({ type: "boolean" }, "false"), false);
  assert.equal(parseField({ type: "string" }, "hello"), "hello");
});

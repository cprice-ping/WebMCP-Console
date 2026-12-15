import assert from "node:assert/strict";
import test from "node:test";
import { createP1Workflows } from "../src/workflows/p1-workflows.js";

const DAY = 24 * 60 * 60 * 1000;

function createAuditFixture() {
  const now = Date.now();
  return [
    { id: "future", recordedAt: new Date(now + DAY).toISOString(), action: { type: "USER.CREATED" } },
    { id: "one-day", recordedAt: new Date(now - DAY).toISOString(), action: { type: "USER.CREATED" } },
    { id: "three-days", recordedAt: new Date(now - 3 * DAY).toISOString(), action: { type: "USER.UPDATED" } },
    { id: "eight-days", recordedAt: new Date(now - 8 * DAY).toISOString(), action: { type: "USER.CREATED" } }
  ];
}

// Apply the query's recordedAt bounds to a multi-day fixture, approximating
// the PingOne activities endpoint without making a live network request.
function mockAuditApi(fixture) {
  const calls = [];
  globalThis.fetch = async (requestUrl) => {
    const url = new URL(requestUrl);
    calls.push(url);
    const filter = url.searchParams.get("filter") || "";
    let since = -Infinity;
    let until = Infinity;
    for (const match of filter.matchAll(/recordedAt (ge|lt) "([^"]+)"/g)) {
      const timestamp = Date.parse(match[2]);
      if (match[1] === "ge") since = timestamp;
      if (match[1] === "lt") until = timestamp;
    }
    const activities = fixture
      .filter((activity) => Date.parse(activity.recordedAt) >= since && Date.parse(activity.recordedAt) < until)
      .map((activity) => ({ ...activity, result: { status: "SUCCESS" } }));
    return {
      ok: true,
      headers: { get: () => "application/json" },
      json: async () => ({ _embedded: { activities } })
    };
  };
  return calls;
}

function auditHandler() {
  return createP1Workflows({
    state: {
      auth: { session: { accessToken: "test-token" } },
      p1: { selectedEnvId: "env-1" }
    },
    render() {},
    addActivity() {},
    saveLastEnvId() {}
  }).toolHandlers["audit.search"];
}

test("since-only returns events across multiple days up to now", async () => {
  const calls = mockAuditApi(createAuditFixture());
  const result = await auditHandler()({ since: new Date(Date.now() - 7 * DAY).toISOString() });

  assert.equal(result.ok, true);
  assert.deepEqual(result.activities.map((activity) => activity.id).sort(), ["one-day", "three-days"]);
  assert.equal(new Set(result.activities.map((activity) => activity.recordedAt.slice(0, 10))).size, 2);

  const filter = calls[0].searchParams.get("filter");
  assert.match(filter, /recordedAt ge "/);
  assert.match(filter, /recordedAt lt "/, "the open upper bound must be explicit (now)");
});

test("until-only returns everything before the supplied time", async () => {
  const calls = mockAuditApi(createAuditFixture());
  const result = await auditHandler()({ until: new Date(Date.now() - 2 * DAY).toISOString() });

  assert.equal(result.ok, true);
  assert.deepEqual(result.activities.map((activity) => activity.id).sort(), ["eight-days", "three-days"]);

  const filter = calls[0].searchParams.get("filter");
  assert.ok(filter.includes('recordedAt ge "1970-01-01T00:00:00.000Z"'), "the missing start must be open-ended");
  assert.match(filter, /recordedAt lt "/);
});

test("no bounds queries all available history instead of an implicit 24h window", async () => {
  mockAuditApi(createAuditFixture());
  const result = await auditHandler()({});

  assert.equal(result.ok, true);
  assert.equal(result.count, 3);
  assert.equal(new Set(result.activities.map((activity) => activity.recordedAt.slice(0, 10))).size, 3);
  assert.ok(result.filter.includes('recordedAt ge "1970-01-01T00:00:00.000Z"'));
  assert.match(result.filter, /recordedAt lt "/);
});

test("explicit since and until still form the caller's exact window", async () => {
  const calls = mockAuditApi(createAuditFixture());
  const now = Date.now();
  const since = new Date(now - 7 * DAY).toISOString();
  const until = new Date(now - 2 * DAY).toISOString();
  const result = await auditHandler()({ since, until });

  assert.deepEqual(result.activities.map((activity) => activity.id), ["three-days"]);
  const filter = calls[0].searchParams.get("filter");
  assert.ok(filter.includes(`recordedAt ge "${since}"`));
  assert.ok(filter.includes(`recordedAt lt "${until}"`));
});

test("invalid bounds are rejected without calling the API", async () => {
  let called = false;
  globalThis.fetch = async () => {
    called = true;
    throw new Error("should not be called");
  };
  const result = await auditHandler()({ since: "not-a-date" });
  assert.equal(result.ok, false);
  assert.equal(called, false);
});

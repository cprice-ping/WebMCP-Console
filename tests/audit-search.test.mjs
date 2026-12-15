import assert from "node:assert/strict";
import test from "node:test";
import { createP1Workflows } from "../src/workflows/p1-workflows.js";

const DAY = 24 * 60 * 60 * 1000;

function createAuditFixture() {
  const now = Date.now();
  return [
    { id: "one-day", recordedAt: new Date(now - DAY).toISOString(), action: { type: "USER.CREATED" } },
    { id: "three-days", recordedAt: new Date(now - 3 * DAY).toISOString(), action: { type: "USER.UPDATED" } },
    { id: "eight-days", recordedAt: new Date(now - 8 * DAY).toISOString(), action: { type: "USER.CREATED" } },
    { id: "thirty-days", recordedAt: new Date(now - 30 * DAY).toISOString(), action: { type: "USER.CREATED" } },
    { id: "eighteen-months", recordedAt: new Date(now - 550 * DAY).toISOString(), action: { type: "USER.CREATED" } }
  ];
}

// Apply the query's bounds and cursor to a multi-day fixture, approximating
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
    const matching = fixture.filter(
      (activity) => Date.parse(activity.recordedAt) >= since && Date.parse(activity.recordedAt) < until
    );
    const limit = Number(url.searchParams.get("limit") || 25);
    const offset = Number(url.searchParams.get("cursor")?.replace("page-", "") || 0);
    const activities = matching.slice(offset, offset + limit).map(
      (activity) => ({ ...activity, result: { status: "SUCCESS" } })
    );
    const nextOffset = offset + limit;
    return {
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      json: async () => ({
        _embedded: { activities },
        ...(nextOffset < matching.length
          ? { _links: { next: { href: `https://api.pingone.com/v1/environments/env-1/activities?cursor=page-${nextOffset}` } } }
          : {})
      })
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

test("since-only returns events across multiple days and completes the window at now", async () => {
  const calls = mockAuditApi(createAuditFixture());
  const since = new Date(Date.now() - 7 * DAY).toISOString();
  const result = await auditHandler()({ since });

  assert.equal(result.ok, true);
  assert.deepEqual(result.activities.map((activity) => activity.id).sort(), ["one-day", "three-days"]);
  assert.equal(new Set(result.activities.map((activity) => activity.recordedAt.slice(0, 10))).size, 2);
  const filter = calls[0].searchParams.get("filter");
  assert.ok(filter.startsWith(`recordedAt ge "${since}" and `));
  assert.match(filter, /recordedAt lt "/, "since-only must run through now, not PingOne's implicit 24h window");
});

test("until-only returns everything in its safe two-year window, not just the last 24h", async () => {
  const calls = mockAuditApi(createAuditFixture());
  const until = new Date(Date.now() - 2 * DAY).toISOString();
  const result = await auditHandler()({ until });

  assert.equal(result.ok, true);
  assert.deepEqual(
    result.activities.map((activity) => activity.id).sort(),
    ["eight-days", "eighteen-months", "thirty-days", "three-days"]
  );

  const expectedLower = new Date(until);
  expectedLower.setUTCFullYear(expectedLower.getUTCFullYear() - 2);
  expectedLower.setUTCDate(expectedLower.getUTCDate() + 1);
  assert.equal(
    calls[0].searchParams.get("filter"),
    `recordedAt ge "${expectedLower.toISOString()}" and recordedAt lt "${until}"`
  );
  assert.ok(!result.filter.includes("1970-01-01"));
});

test("no bounds returns HTTP 200 latest events and sends no filter parameter", async () => {
  const calls = mockAuditApi(createAuditFixture());
  const result = await auditHandler()({});

  assert.equal(result.ok, true);
  assert.equal(result.count, 5);
  assert.equal(calls[0].searchParams.has("filter"), false);
  assert.equal(Object.hasOwn(result, "filter"), false);
});

test("explicit since and until still form the caller's exact window", async () => {
  const calls = mockAuditApi(createAuditFixture());
  const now = Date.now();
  const since = new Date(now - 7 * DAY).toISOString();
  const until = new Date(now - 2 * DAY).toISOString();
  const result = await auditHandler()({ since, until });

  assert.deepEqual(result.activities.map((activity) => activity.id), ["three-days"]);
  assert.equal(
    calls[0].searchParams.get("filter"),
    `recordedAt ge "${since}" and recordedAt lt "${until}"`
  );
});

test("has_more exposes the next cursor and the following page uses it", async () => {
  const calls = mockAuditApi(createAuditFixture().slice(0, 4));
  const handler = auditHandler();

  const first = await handler({ limit: 2 });
  assert.equal(first.count, 2);
  assert.equal(first.has_more, true);
  assert.equal(first.next_cursor, "page-2");
  assert.deepEqual(first.activities.map((activity) => activity.id), ["one-day", "three-days"]);

  const second = await handler({ limit: 2, cursor: first.next_cursor });
  assert.equal(calls[1].searchParams.get("cursor"), "page-2");
  assert.equal(second.count, 2);
  assert.equal(second.has_more, false);
  assert.equal(Object.hasOwn(second, "next_cursor"), false);
  assert.deepEqual(second.activities.map((activity) => activity.id), ["eight-days", "thirty-days"]);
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

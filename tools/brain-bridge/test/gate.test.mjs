import test from "node:test";
import assert from "node:assert/strict";
import {
  CircuitBreaker,
  ConcurrencyGate,
  DuplicateDetector,
  QueueFullError,
  QueueTimeoutError,
  RateLimiter,
} from "../lib/gate.mjs";

test("gate serializes work to one concurrent slot", async () => {
  const gate = new ConcurrencyGate({ maxConcurrent: 1, maxQueue: 2, queueWaitMs: 1000 });
  const order = [];

  const release1 = await gate.acquire();
  order.push("first");

  let secondAcquired = false;
  const second = gate.acquire().then((release) => {
    secondAcquired = true;
    order.push("second");
    return release;
  });

  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(secondAcquired, false, "second must wait while the first is in flight");
  assert.equal(gate.stats.active, 1);
  assert.equal(gate.stats.queued, 1);

  release1();
  const release2 = await second;
  assert.equal(secondAcquired, true);
  assert.deepEqual(order, ["first", "second"]);
  release2();
  assert.equal(gate.stats.active, 0);
});

test("gate rejects when the wait queue is full", async () => {
  const gate = new ConcurrencyGate({ maxConcurrent: 1, maxQueue: 0, queueWaitMs: 1000 });
  const release = await gate.acquire();
  await assert.rejects(() => gate.acquire(), QueueFullError);
  release();
});

test("gate times out a queued waiter", async () => {
  const gate = new ConcurrencyGate({ maxConcurrent: 1, maxQueue: 3, queueWaitMs: 40 });
  const release = await gate.acquire();
  await assert.rejects(() => gate.acquire(), QueueTimeoutError);
  release();
});

test("gate releases the slot when a queued client disconnects", async () => {
  const gate = new ConcurrencyGate({ maxConcurrent: 1, maxQueue: 3, queueWaitMs: 5000 });
  const release = await gate.acquire();
  const controller = new AbortController();
  const queued = gate.acquire({ signal: controller.signal });
  controller.abort();
  await assert.rejects(() => queued, QueueTimeoutError);
  assert.equal(gate.stats.queued, 0);
  release();
});

test("release is idempotent", async () => {
  const gate = new ConcurrencyGate({ maxConcurrent: 1, maxQueue: 1, queueWaitMs: 1000 });
  const release = await gate.acquire();
  release();
  release();
  assert.equal(gate.stats.active, 0);
});

test("rate limiter blocks past the per-window limit", () => {
  let clock = 0;
  const limiter = new RateLimiter({ limit: 2, windowMs: 60000, now: () => clock });
  assert.equal(limiter.take("k").ok, true);
  assert.equal(limiter.take("k").ok, true);
  const blocked = limiter.take("k");
  assert.equal(blocked.ok, false);
  assert.ok(blocked.retryAfterSec >= 1);
  assert.equal(limiter.take("other").ok, true);
  clock += 60001;
  assert.equal(limiter.take("k").ok, true);
});

test("circuit breaker opens after repeated failures and half-opens after cooldown", () => {
  let clock = 0;
  const breaker = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 1000, now: () => clock });
  assert.equal(breaker.allow(), true);
  breaker.recordFailure();
  breaker.recordFailure();
  breaker.recordFailure();
  assert.equal(breaker.allow(), false);
  assert.equal(breaker.status.state, "open");
  clock += 1000;
  assert.equal(breaker.allow(), true);
  assert.equal(breaker.status.state, "half-open");
  breaker.recordSuccess();
  assert.equal(breaker.status.state, "closed");
  assert.equal(breaker.status.failures, 0);
});

test("duplicate detector catches repeats inside the window only", () => {
  let clock = 1000;
  const detector = new DuplicateDetector({ windowMs: 500, now: () => clock });
  assert.equal(detector.isDuplicate("abc"), false);
  assert.equal(detector.isDuplicate("abc"), true);
  assert.equal(detector.isDuplicate("def"), false);
  clock += 501;
  assert.equal(detector.isDuplicate("abc"), false);
});

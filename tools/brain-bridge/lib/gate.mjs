/**
 * Resource protection for the single local brain.
 *
 *  - ConcurrencyGate: one inference at a time, bounded FIFO wait queue with a
 *    deadline, so a remote workload cannot starve interactive PC/Android use.
 *  - RateLimiter: fixed-window per client, to bound request volume.
 *  - CircuitBreaker: stops hammering an offline brain and reports it truthfully.
 *  - DuplicateDetector: refuses an identical body inside a short window.
 */

import { createHash } from "node:crypto";

export class QueueFullError extends Error {
  constructor() {
    super("bridge queue is full");
    this.name = "QueueFullError";
  }
}

export class QueueTimeoutError extends Error {
  constructor() {
    super("bridge queue wait timed out");
    this.name = "QueueTimeoutError";
  }
}

export class ConcurrencyGate {
  constructor({ maxConcurrent = 1, maxQueue = 2, queueWaitMs = 60000, now = () => Date.now() } = {}) {
    this.maxConcurrent = maxConcurrent;
    this.maxQueue = maxQueue;
    this.queueWaitMs = queueWaitMs;
    this.now = now;
    this.active = 0;
    this.waiters = [];
  }

  get stats() {
    return { active: this.active, queued: this.waiters.length };
  }

  acquire({ signal } = {}) {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return Promise.resolve(this._makeRelease(this.active));
    }
    if (this.waiters.length >= this.maxQueue) {
      return Promise.reject(new QueueFullError());
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null, onAbort: null, signal: null };

      const settleReject = (error) => {
        this._remove(waiter);
        if (waiter.timer) clearTimeout(waiter.timer);
        if (waiter.onAbort && signal) signal.removeEventListener("abort", waiter.onAbort);
        reject(error);
      };

      waiter.timer = setTimeout(() => settleReject(new QueueTimeoutError()), this.queueWaitMs);

      if (signal) {
        waiter.signal = signal;
        if (signal.aborted) {
          settleReject(new QueueTimeoutError());
          return;
        }
        waiter.onAbort = () => settleReject(new QueueTimeoutError());
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  _remove(waiter) {
    const index = this.waiters.indexOf(waiter);
    if (index !== -1) this.waiters.splice(index, 1);
  }

  _makeRelease(slot) {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      const next = this.waiters.shift();
      if (next) {
        if (next.timer) clearTimeout(next.timer);
        if (next.onAbort) next.signal?.removeEventListener?.("abort", next.onAbort);
        this.active += 1;
        next.resolve(this._makeRelease(slot));
      }
    };
  }
}

export class RateLimiter {
  constructor({ limit = 30, windowMs = 60000, now = () => Date.now() } = {}) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = now;
    this.buckets = new Map();
    this.lastPrune = now();
  }

  take(key) {
    const at = this.now();
    if (at - this.lastPrune > this.windowMs * 5) this._prune(at);
    let bucket = this.buckets.get(key);
    if (!bucket || at - bucket.start >= this.windowMs) {
      bucket = { start: at, count: 0 };
      this.buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count <= this.limit) return { ok: true };
    const retryAfterSec = Math.max(1, Math.ceil((bucket.start + this.windowMs - at) / 1000));
    return { ok: false, retryAfterSec };
  }

  _prune(at) {
    for (const [key, bucket] of this.buckets) {
      if (at - bucket.start >= this.windowMs * 5) this.buckets.delete(key);
    }
    this.lastPrune = at;
  }
}

export class CircuitBreaker {
  constructor({ failureThreshold = 3, cooldownMs = 30000, now = () => Date.now() } = {}) {
    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
    this.now = now;
    this.state = "closed";
    this.failures = 0;
    this.openedAt = 0;
  }

  allow() {
    if (this.state === "open") {
      if (this.now() - this.openedAt >= this.cooldownMs) {
        this.state = "half-open";
        return true;
      }
      return false;
    }
    return true;
  }

  recordSuccess() {
    this.failures = 0;
    this.state = "closed";
  }

  recordFailure() {
    this.failures += 1;
    if (this.state === "half-open" || this.failures >= this.failureThreshold) {
      this.state = "open";
      this.openedAt = this.now();
    }
  }

  get status() {
    return { state: this.state, failures: this.failures };
  }
}

/**
 * Replay protection for Access assertions.
 *
 * Cloudflare mints a fresh Cf-Access-Jwt-Assertion per request, so a repeated
 * assertion is a replay, not normal traffic. The cache is keyed by token hash
 * and bounded; it never stores the token itself.
 */
export class ReplayGuard {
  constructor({ ttlMs = 600000, maxEntries = 5000, now = () => Date.now() } = {}) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.now = now;
    this.entries = new Map();
  }

  isReplay(token) {
    if (typeof token !== "string" || token.length === 0) return false;
    const key = createHash("sha256").update(token).digest("hex");
    const at = this.now();
    const previous = this.entries.get(key);
    if (previous !== undefined && at - previous < this.ttlMs) return true;
    this.entries.set(key, at);
    if (this.entries.size > this.maxEntries) this._prune(at);
    return false;
  }

  _prune(at) {
    for (const [key, stamp] of this.entries) {
      if (at - stamp >= this.ttlMs) this.entries.delete(key);
    }
    for (const key of this.entries.keys()) {
      if (this.entries.size <= this.maxEntries) break;
      this.entries.delete(key);
    }
  }
}

export class DuplicateDetector {
  constructor({ windowMs = 10000, now = () => Date.now() } = {}) {
    this.windowMs = windowMs;
    this.now = now;
    this.seen = new Map();
    this.lastPrune = now();
  }

  isDuplicate(key) {
    if (this.windowMs <= 0) return false;
    const at = this.now();
    if (at - this.lastPrune > this.windowMs * 10) this._prune(at);
    const previous = this.seen.get(key);
    if (previous !== undefined && at - previous < this.windowMs) return true;
    this.seen.set(key, at);
    return false;
  }

  _prune(at) {
    for (const [key, stamp] of this.seen) {
      if (at - stamp >= this.windowMs) this.seen.delete(key);
    }
    this.lastPrune = at;
  }
}

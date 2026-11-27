export class QueueFullError extends Error {
  constructor(maxQueueLength) {
    super(`Request queue is full (maximum ${maxQueueLength} waiting requests)`);
    this.name = 'QueueFullError';
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Limits how many tasks run at once and spaces out their start times, so bursts
 * of API calls do not turn into bursts of Google page loads.
 */
export class RequestLimiter {
  constructor({ maxConcurrent = 1, minIntervalMs = 0, maxQueueLength = 20 } = {}) {
    this.maxConcurrent = Math.max(1, maxConcurrent);
    this.minIntervalMs = Math.max(0, minIntervalMs);
    this.maxQueueLength = Math.max(0, maxQueueLength);

    this.activeCount = 0;
    this.waiters = [];
    this.nextStartAt = 0;
  }

  async run(task) {
    await this.acquireSlot();

    try {
      await this.waitForStartTime();
      return await task();
    } finally {
      this.releaseSlot();
    }
  }

  acquireSlot() {
    if (this.activeCount < this.maxConcurrent) {
      this.activeCount += 1;
      return Promise.resolve();
    }

    if (this.waiters.length >= this.maxQueueLength) {
      return Promise.reject(new QueueFullError(this.maxQueueLength));
    }

    return new Promise((resolve) => this.waiters.push(resolve));
  }

  releaseSlot() {
    const nextWaiter = this.waiters.shift();

    if (nextWaiter) {
      // The slot is handed over directly, so activeCount stays unchanged.
      nextWaiter();
      return;
    }

    this.activeCount -= 1;
  }

  async waitForStartTime() {
    const now = Date.now();
    const startAt = Math.max(now, this.nextStartAt);

    // Reserve the next start time before sleeping so concurrent tasks stay spaced out.
    this.nextStartAt = startAt + this.minIntervalMs;

    if (startAt > now) {
      await sleep(startAt - now);
    }
  }
}

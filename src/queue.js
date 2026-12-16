import { config } from './config.js';

/**
 * Bounded FIFO async concurrency queue.
 * Prevents CPU/DB pool exhaustion when many users sign up or write simultaneously.
 */
export class TaskQueue {
  constructor(concurrency = 4, maxPending = 200) {
    this.concurrency = Math.max(1, concurrency);
    this.maxPending = maxPending;
    this.active = 0;
    this.queue = [];
  }

  stats() {
    return {
      active: this.active,
      pending: this.queue.length,
      concurrency: this.concurrency,
    };
  }

  run(fn) {
    if (this.queue.length >= this.maxPending) {
      const err = new Error('Server busy, please try again in a moment');
      err.status = 503;
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ fn, resolve, reject });
      this.#drain();
    });
  }

  #drain() {
    while (this.active < this.concurrency && this.queue.length > 0) {
      const job = this.queue.shift();
      this.active++;
      Promise.resolve()
        .then(() => job.fn())
        .then(job.resolve, job.reject)
        .finally(() => {
          this.active--;
          this.#drain();
        });
    }
  }
}

export const signupQueue = new TaskQueue(config.signupConcurrency, 250);

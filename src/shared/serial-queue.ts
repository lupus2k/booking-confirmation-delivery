export class SerialQueue {
  waiting = 0;
  private tail = Promise.resolve();

  /** Wait for all tasks accepted so far, including the active task. */
  drain() {
    return this.tail;
  }

  /** Run tasks in order. Only the caller receives a failure, so later tasks can still run. */
  run<T>(task: () => Promise<T>): Promise<T> {
    this.waiting++;
    const result = this.tail.then(() => {
      this.waiting--;
      return task();
    });
    this.tail = result.then(() => {}, () => {});
    return result;
  }
}

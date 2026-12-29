export class SerialQueue {
  private tail = Promise.resolve();

  /** Run tasks in order. Only the caller receives a failure, so later tasks can still run. */
  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task);
    this.tail = result.then(() => {}, () => {});
    return result;
  }
}

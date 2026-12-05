/** Bounds how much work runs at once: `permits` holders at a time, the rest wait their turn in order. */
export class Semaphore {
  #available: number;
  readonly #waiting: (() => void)[] = [];

  constructor(permits: number) {
    if (!Number.isInteger(permits) || permits < 1) throw new RangeError(`permits must be 1 or more, not ${permits}`);
    this.#available = permits;
  }

  /** Waits for a permit, released when the returned value is disposed of, eg: `using _ = await semaphore.acquire()`. */
  async acquire(): Promise<Disposable> {
    if (this.#available > 0) this.#available--;
    else await new Promise<void>((resolve) => this.#waiting.push(resolve));
    let released = false;
    return {
      [Symbol.dispose]: () => {
        if (released) return;
        released = true;
        const next = this.#waiting.shift();
        if (next) next();
        else this.#available++;
      },
    };
  }

  /** Runs `task` once a permit is free, releasing it when `task` settles. */
  async run<T>(task: () => Promise<T>): Promise<T> {
    using _ = await this.acquire();
    return await task();
  }
}

/** Runs one task at a time, in the order they arrive. */
export class Mutex extends Semaphore {
  constructor() {
    super(1);
  }
}

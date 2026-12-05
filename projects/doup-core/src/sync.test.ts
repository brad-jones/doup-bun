import { describe, expect, test } from "bun:test";
import { Semaphore } from "./sync.ts";

describe("Semaphore", () => {
  test("never lets more than its permits run at once, in arrival order", async () => {
    const semaphore = new Semaphore(2);
    let running = 0;
    let max = 0;
    const order: number[] = [];
    await Promise.all(Array.from({ length: 6 }, (_, i) =>
      semaphore.run(async () => {
        order.push(i);
        max = Math.max(max, ++running);
        await Bun.sleep(5);
        running--;
      })));
    expect(max).toBe(2);
    expect(order).toEqual([0, 1, 2, 3, 4, 5]);
  });

  test("releases a permit when the task fails", async () => {
    const semaphore = new Semaphore(1);
    await expect(semaphore.run(() => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(await semaphore.run(async () => "ok")).toBe("ok");
  });
});

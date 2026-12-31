// Time as the waits see it. The tests give their own.

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<unknown>;
}

export const realClock: Clock = { now: Date.now, sleep: Bun.sleep };

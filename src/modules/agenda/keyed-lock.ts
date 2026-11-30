const pending = new Map<string, Promise<void>>();

export async function withKeyedLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = pending.get(key);
  const { promise, resolve } = Promise.withResolvers<void>();
  pending.set(key, promise);

  await previous;
  try {
    return await run();
  } finally {
    if (pending.get(key) === promise) pending.delete(key);
    resolve();
  }
}

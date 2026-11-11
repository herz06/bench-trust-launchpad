import "server-only";

/**
 * `read`'s value, or a rejection once `timeoutMs` have passed. What `read`
 * brings after that is dropped. For reads that visitors' requests wait for:
 * a chain or a database that hangs mustn't hold them for as long as it
 * likes (market-runtime.ts, token-directory.ts).
 */
export function within<T>(read: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
  });
  // The read left behind mustn't end as an unhandled rejection.
  read.catch(() => {});
  return Promise.race([read, late]).finally(() => clearTimeout(timer));
}

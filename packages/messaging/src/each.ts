/**
 * Everybody in a queue, one at a time, where one person's failure stays theirs.
 *
 * It is written to the log and left for the next run. Letting it end the loop
 * made everybody after them wait, and wait again whenever the same row failed
 * again. Returns how many failed.
 */
export async function eachOne<T>(rows: T[], name: (row: T) => string, run: (row: T) => Promise<void>): Promise<number> {
  let failed = 0;
  for (const row of rows) {
    try {
      await run(row);
    } catch (err) {
      failed += 1;
      console.error(`${name(row)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return failed;
}

const PARALLEL_WRITES = 4

/** Runs one write for each row, a few at a time, so the other requests of the page still get
 *  through. The answers are in the order of the rows. */
export async function settleAll<T>(rows: readonly T[], write: (row: T) => Promise<unknown>) {
  const answers: PromiseSettledResult<unknown>[] = []
  const queue = rows.entries()
  const work = async () => {
    for (const [index, row] of queue) {
      const [answer] = await Promise.allSettled([write(row)])
      answers[index] = answer
    }
  }
  await Promise.all(Array.from({ length: PARALLEL_WRITES }, work))
  return answers
}

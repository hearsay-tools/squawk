/**
 * A JSON GET that survives a RESET idle connection.
 *
 * Specs boot a server, drive the browser for tens of seconds, then read the API back. Node's
 * fetch pools the connection opened during the health probe, and reusing a socket the server has
 * since closed surfaces as `ECONNRESET` — a dead connection, never a dead server (the process is
 * still answering the browser at that moment). One retry opens a fresh one.
 */
export async function getJson<T>(url: string): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return (await (await fetch(url)).json()) as T
    } catch (error) {
      if (attempt >= 2) throw error
      await new Promise((r) => setTimeout(r, 250))
    }
  }
}

// The conversations an ACP CLI keeps: a resume finds only a session it saved. With an args file or
// an explicit store the mock keeps them in a file, as a later process sees them; with neither (a
// plain unit run) it resumes any id.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

function readStore(path) {
  try { const store = JSON.parse(readFileSync(path, 'utf8')); if (store?.sessions) return store; } catch { /* absent or corrupt */ }
  return { seq: 0, sessions: {} };
}

/** `file` and `suffix` name the same store as the `sessionStore` of the runner's `mock.ts`.
 *  `refused` lists the ids the mock never holds. */
export function acpSessionStore({ file, suffix, refused }) {
  const path = file || (process.env.HSQ_MOCK_ARGS_FILE && `${process.env.HSQ_MOCK_ARGS_FILE}${suffix}`);
  return {
    save(id) {
      if (!path) return;
      const store = readStore(path);
      store.sessions[id] = { id };
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(store));
    },
    has(id) {
      if (refused.includes(id)) return false;
      if (!path) return true;
      return existsSync(path) && Boolean(readStore(path).sessions[id]);
    },
  };
}

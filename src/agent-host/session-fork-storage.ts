import fs from "node:fs";
import path from "node:path";
import type { ExecutionLogStore } from "./execution-log-store";
import { SessionManager, type SessionEntry, type SessionHeader } from "@earendil-works/pi-coding-agent";

export function writeTranscript(file: string, header: SessionHeader, entries: readonly SessionEntry[]): void {
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(header) + "\n");
    for (const entry of entries) fs.writeFileSync(fd, JSON.stringify(entry) + "\n");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Desktop publishes a selectable fork immediately, even if Pi would defer its first write until a user turn. */
export function forkMessageSession(cwd: string, sessionDir: string, sourceFile: string, parentId: string | null) {
  const child = parentId
    ? SessionManager.open(sourceFile, sessionDir)
    : SessionManager.create(cwd, sessionDir, { parentSession: sourceFile });
  const file = parentId ? child.createBranchedSession(parentId) : child.getSessionFile();
  const header = child.getHeader();
  if (!file || !header) throw new Error("Failed to create forked session");
  if (!fs.existsSync(file)) {
    fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
    // Construct the header and setup entries privately before exposing the fork to the index/watcher.
    const staging = fs.mkdtempSync(path.join(sessionDir, ".pi-fork-"));
    const pending = path.join(staging, "transcript");
    try {
      writeTranscript(pending, header, child.getEntries());
      publishExclusive(pending, file);
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }
  return { file, manager: child };
}

function publishExclusive(pending: string, file: string) {
  try {
    fs.linkSync(pending, file);
  } catch (error) {
    if (
      !["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK", "EXDEV"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      )
    )
      throw error;
    fs.copyFileSync(pending, file, fs.constants.COPYFILE_EXCL);
  }
}

/** Keep the transcript private until both execution history and permissions are ready. */
export async function publishMessageFork(
  cwd: string,
  sessionDir: string,
  source: string,
  parentId: string | null,
  history: ExecutionLogStore | undefined,
  commit: (id: string, publish: () => void) => Promise<void>,
) {
  const staging = fs.mkdtempSync(path.join(sessionDir, ".pi-fork-"));
  try {
    const child = forkMessageSession(cwd, staging, source, parentId);
    const file = path.join(sessionDir, path.basename(child.file));
    const pending = path.join(staging, "transcript");
    fs.renameSync(child.file, pending);
    const id = child.manager.getSessionId();
    const target = history?.forkTarget(id);
    const claim = target?.reserveForkTarget();
    let published = false;
    try {
      await history?.copyBranch(id, new Set(child.manager.getBranch().map((entry) => entry.id)));
      await commit(id, () => {
        if (target && claim && !target.ownsForkTarget(claim))
          throw new Error("Execution history ownership changed during fork");
        publishExclusive(pending, file);
        published = true;
      });
      return { id, file };
    } finally {
      if (!published && target && claim) target.rollbackForkTarget(claim);
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

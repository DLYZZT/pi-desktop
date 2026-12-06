import { getSessionContentSnapshot } from "./session-content-cache.ts";
import { resolveSessionPath } from "./session-reader";
export { isFilePathReferencedByEntries } from "../shared/session-file-references-core";
import { isFilePathReferencedByEntries, isValidSessionId } from "../shared/session-file-references-core";

export async function isFilePathReferencedBySession(filePath: string, sessionId: string | null): Promise<boolean> {
  if (!isValidSessionId(sessionId)) return false;
  try {
    const sessionPath = await resolveSessionPath(sessionId);
    if (!sessionPath) return false;
    return isFilePathReferencedByEntries(filePath, getSessionContentSnapshot(sessionPath).entries);
  } catch {
    return false;
  }
}

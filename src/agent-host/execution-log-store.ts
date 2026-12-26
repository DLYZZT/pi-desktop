import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  createReadStream,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  type BigIntStats,
} from "node:fs";
import { mkdir, open, readFile, rm, stat, writeFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import type {
  ExecutionHistoryPage,
  ExecutionPayload,
  ExecutionQuery,
  ExecutionContentChunk,
  ToolExecutionRecord,
} from "../contract/executions";
import { desktopDataRoot } from "./desktop-data-root";

const INLINE_BYTES = 4 * 1024;
const MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;
const MAX_INDEX_RECORDS = 10_000;
const TERMINAL = new Set(["succeeded", "failed", "blocked", "cancelled", "interrupted"]);
export function isTerminalExecution(status: string): boolean {
  return TERMINAL.has(status);
}

export function forkFileIdentity(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

export interface ForkHistoryOwnership {
  directory: string;
  journal: string;
}

async function readFullyAt(handle: FileHandle, buffer: Buffer, position: number): Promise<void> {
  for (let offset = 0; offset < buffer.length;) {
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, position + offset);
    if (!bytesRead) throw new Error("Unexpected end of file while reading execution history");
    offset += bytesRead;
  }
}

function safeId(value: string): string {
  if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(value)) throw new Error("Invalid execution-history session ID");
  return value;
}

/** Append-only event snapshots. Ordinary queries never repair files or mutate native JSONL. */
export class ExecutionLogStore {
  readonly sessionId: string;
  private readonly directory: string;
  private readonly journal: string;
  private queue: Promise<void> = Promise.resolve();
  private sequence = 0;

  constructor(
    sessionId: string,
    private readonly root = desktopDataRoot(),
  ) {
    this.sessionId = safeId(sessionId);
    this.directory = path.join(root, "tool-executions", sessionId);
    this.journal = path.join(root, "tool-executions", `${sessionId}.jsonl`);
  }

  forkTarget(id: string) {
    return new ExecutionLogStore(id, this.root);
  }

  journalStat() {
    return statSync(this.journal, { bigint: true, throwIfNoEntry: false });
  }

  /** Claim both names exclusively before a fork may append history or roll it back. */
  reserveForkTarget() {
    mkdirSync(path.dirname(this.journal), { recursive: true, mode: 0o700 });
    mkdirSync(this.directory, { mode: 0o700 });
    const directory = lstatSync(this.directory, { bigint: true });
    let journal: BigIntStats | undefined;
    try {
      const fd = openSync(this.journal, "wx", 0o600);
      try {
        journal = fstatSync(fd, { bigint: true });
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if (journal && this.owns(this.journal, forkFileIdentity(journal))) unlinkSync(this.journal);
      if (this.owns(this.directory, forkFileIdentity(directory))) rmdirSync(this.directory);
      throw error;
    }
    return { directory: forkFileIdentity(directory), journal: forkFileIdentity(journal) };
  }

  private owns(filename: string, identity: string): boolean {
    const current = lstatSync(filename, { bigint: true, throwIfNoEntry: false });
    return !!current && forkFileIdentity(current) === identity;
  }

  ownsForkTarget(ownership: ForkHistoryOwnership): boolean {
    return this.owns(this.journal, ownership.journal) && this.owns(this.directory, ownership.directory);
  }

  rollbackForkTarget(ownership: ForkHistoryOwnership): void {
    if (this.owns(this.journal, ownership.journal)) unlinkSync(this.journal);
    if (this.owns(this.directory, ownership.directory)) rmSync(this.directory, { recursive: true });
  }

  /** Read a fixed byte range. A damaged line never hides later, independently framed records. */
  private async scanJournal(visit: (entry: ToolExecutionRecord) => void | Promise<void>) {
    let complete = !existsSync(path.join(this.directory, "incomplete"));
    let truncatedTail = false;
    const size = Number(this.journalStat()?.size ?? 0n);
    if (!size) return { complete, truncatedTail };
    const lines = createInterface({
      input: createReadStream(this.journal, { encoding: "utf8", end: size - 1 }),
      crlfDelay: Infinity,
    });
    for await (const line of lines) {
      truncatedTail = false;
      if (!line.trim()) continue;
      let entry: ToolExecutionRecord;
      try {
        entry = JSON.parse(line) as ToolExecutionRecord;
      } catch {
        truncatedTail = true;
        complete = false;
        continue;
      }
      if (
        !entry ||
        typeof entry !== "object" ||
        entry.schemaVersion !== 1 ||
        entry.sessionId !== this.sessionId ||
        typeof entry.executionId !== "string" ||
        !Number.isSafeInteger(entry.sequence) ||
        entry.sequence < 1 ||
        typeof entry.toolName !== "string" ||
        !(isTerminalExecution(entry.status) || entry.status === "requested" || entry.status === "running")
      ) {
        complete = false;
        continue;
      }
      this.sequence = Math.max(this.sequence, entry.sequence);
      const work = visit(entry);
      if (work) await work;
    }
    // A malformed, newline-terminated record is corruption, not a partial append.
    if (truncatedTail) {
      const handle = await open(this.journal, "r");
      try {
        const last = Buffer.alloc(1);
        await readFullyAt(handle, last, size - 1);
        truncatedTail = last[0] !== 10 && last[0] !== 13;
      } finally {
        await handle.close();
      }
    }
    return { complete, truncatedTail };
  }

  async readLatest(
    query: ExecutionQuery = {},
    anchorIds?: ReadonlySet<string>,
    filter?: { source?: string; excludeTool?: string; toolNames?: ReadonlySet<string>; project?: boolean },
  ): Promise<ExecutionHistoryPage> {
    const latest = new Map<string, ToolExecutionRecord>();
    let evicted = false;
    const scan = await this.scanJournal((entry) => {
      if (anchorIds && (!entry.anchorEntryId || !anchorIds.has(entry.anchorEntryId))) return;
      if (filter?.source && entry.source !== filter.source) return;
      if (filter?.excludeTool && entry.toolName === filter.excludeTool) return;
      if (filter?.toolNames && !filter.toolNames.has(entry.toolName)) return;
      if (query.executionId && entry.executionId !== query.executionId) return;
      if (
        query.parentToolCallId &&
        entry.parentToolCallId !== query.parentToolCallId &&
        entry.rootToolCallId !== query.parentToolCallId
      )
        return;
      latest.delete(entry.executionId);
      latest.set(entry.executionId, entry);
      if (latest.size > MAX_INDEX_RECORDS) {
        latest.delete(latest.keys().next().value!);
        evicted = true;
      }
    });
    const limit = Math.max(1, Math.min(MAX_INDEX_RECORDS, Number.isSafeInteger(query.limit) ? query.limit! : 50));
    const records = [...latest.values()]
      .filter((entry) => query.beforeSequence === undefined || entry.sequence < query.beforeSequence)
      .sort((a, b) => b.sequence - a.sequence);
    const selected = records.slice(0, limit);
    let remaining = Math.max(0, Math.min(2 * 1024 * 1024, query.maxContentBytes ?? 128 * 1024));
    for (const entry of selected)
      for (const key of ["arguments", "result", "output"] as const) {
        const payload = entry[key];
        if (!payload) continue;
        if (payload.ref) {
          if (!query.includeContent || payload.ref.bytes > remaining) continue;
          const value = await this.readContent(payload.ref.hash, payload.ref.bytes);
          remaining -= payload.ref.bytes;
          entry[key] = { ...payload, value };
        } else if (filter?.project && "value" in payload) {
          const json = JSON.stringify(payload.value),
            bytes = Buffer.byteLength(json);
          if (query.includeContent && bytes <= remaining) remaining -= bytes;
          else {
            const { value: _value, ...metadata } = payload;
            entry[key] = { ...metadata, preview: json.slice(0, 512), contentOmitted: true };
          }
        }
      }
    return {
      records: selected,
      ...(records.length > limit ? { nextBeforeSequence: selected.at(-1)!.sequence } : {}),
      complete: scan.complete && !evicted,
      truncatedTail: scan.truncatedTail,
    };
  }

  async payload(value: unknown): Promise<ExecutionPayload> {
    let json: string;
    try {
      json = JSON.stringify(value ?? null);
      if (typeof json !== "string") return { complete: false, reason: "Payload is not JSON-serializable" };
    } catch {
      return { complete: false, reason: "Result is not JSON-serializable" };
    }
    const bytes = Buffer.byteLength(json);
    if (bytes <= INLINE_BYTES) return { value: JSON.parse(json) as unknown, complete: true };
    const preview = Buffer.from(json).subarray(0, 4096).toString("utf8");
    if (bytes > MAX_PAYLOAD_BYTES)
      return { preview, complete: false, reason: "Execution payload exceeds the 32 MiB storage budget" };
    const hash = createHash("sha256").update(json).digest("hex");
    await mkdir(path.join(this.directory, "content"), { recursive: true, mode: 0o700 });
    const filename = path.join(this.directory, "content", `${hash}.json`),
      temp = `${filename}.${randomUUID()}.tmp`;
    try {
      const handle = await open(temp, "wx", 0o600);
      try {
        await handle.writeFile(json, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      renameSync(temp, filename);
    } finally {
      await rm(temp, { force: true });
    }
    return { ref: { hash, bytes }, preview, complete: true };
  }

  async readContent(hash: string, maxBytes: number): Promise<unknown> {
    if (!/^[a-f0-9]{64}$/u.test(hash)) throw new Error("Invalid execution content reference");
    const filename = path.join(this.directory, "content", `${hash}.json`);
    if (
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 0 ||
      (await stat(filename)).size > Math.min(MAX_PAYLOAD_BYTES, maxBytes)
    )
      throw new Error("Execution content exceeds the read budget");
    const json = await readFile(filename, "utf8");
    if (createHash("sha256").update(json).digest("hex") !== hash)
      throw new Error("Execution content integrity check failed");
    return JSON.parse(json) as unknown;
  }

  async readContentChunk(hash: string, offset: number, maxBytes = 64 * 1024): Promise<ExecutionContentChunk> {
    if (
      !/^[a-f0-9]{64}$/u.test(hash) ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 4 ||
      maxBytes > 2097152
    )
      throw new Error("Invalid execution content chunk");
    const filename = path.join(this.directory, "content", `${hash}.json`),
      handle = await open(filename, "r");
    try {
      const size = (await handle.stat()).size;
      if (size > MAX_PAYLOAD_BYTES || offset > size) throw new Error("Execution content exceeds the read budget");
      const digest = createHash("sha256");
      for await (const chunk of createReadStream(filename, {
        fd: handle.fd,
        autoClose: false,
        start: 0,
        end: size - 1,
      }))
        digest.update(chunk);
      if (digest.digest("hex") !== hash) throw new Error("Execution content integrity check failed");
      const bytes = Buffer.alloc(Math.min(maxBytes, size - offset));
      await readFullyAt(handle, bytes, offset);
      if (bytes.length && (bytes[0]! & 0xc0) === 0x80)
        throw new Error("Execution content offset splits a UTF-8 character");
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: offset + bytes.length < size });
      const nextOffset = offset + Buffer.byteLength(text);
      return { text, offset, totalBytes: size, ...(nextOffset < size ? { nextOffset } : {}) };
    } finally {
      await handle.close();
    }
  }

  append(record: Omit<ToolExecutionRecord, "schemaVersion" | "sequence" | "sessionId">): Promise<ToolExecutionRecord> {
    let saved!: ToolExecutionRecord;
    const task = this.queue.then(async () => {
      saved = structuredClone({ ...record, schemaVersion: 1, sessionId: this.sessionId, sequence: ++this.sequence });
      await mkdir(path.dirname(this.journal), { recursive: true, mode: 0o700 });
      const handle = await open(this.journal, "a", 0o600);
      try {
        await handle.writeFile(JSON.stringify(saved) + "\n", "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
    });
    this.queue = task.catch(() => undefined);
    return task.then(() => saved);
  }
  async flush(): Promise<void> {
    await this.queue;
  }

  async recoverInterrupted(): Promise<ToolExecutionRecord[]> {
    await this.recoverAppendBoundary();
    // Recovery needs outstanding calls, not the bounded index used by history pages.
    // Leave damaged interior lines in place for diagnostics. Queries still report
    // incomplete history and export/fork still refuse to claim a complete copy.
    const pending = new Map<string, ToolExecutionRecord>();
    await this.scanJournal((entry) => {
      if (isTerminalExecution(entry.status)) pending.delete(entry.executionId);
      else pending.set(entry.executionId, entry);
    });
    const recovered: ToolExecutionRecord[] = [];
    for (const record of pending.values())
      recovered.push(
        await this.append({
          ...record,
          status: "interrupted",
          outcomeUnknown: true,
          endedAt: Date.now(),
          error: "Previous Host ended without a durable terminal record",
        }),
      );
    return recovered;
  }

  async copyBranch(targetId: string, anchorIds: ReadonlySet<string>): Promise<void> {
    if (targetId === this.sessionId) throw new Error("Cannot fork execution history into itself");
    await this.flush();
    const target = this.forkTarget(targetId);
    // Keep only offsets in the logical record stream on the first pass. The UI
    // index can evict records, and retaining every payload would be unbounded.
    const latest = new Map<string, number>();
    let index = 0;
    const before = this.journalStat();
    const scan = await this.scanJournal((entry) => {
      if (entry.anchorEntryId && anchorIds.has(entry.anchorEntryId)) latest.set(entry.executionId, index);
      index++;
    });
    if (!scan.complete) {
      // A bad line may not even identify a branch. Never copy its raw bytes
      // into a child or claim a complete history when its provenance is unclear.
      await mkdir(target.directory, { recursive: true, mode: 0o700 });
      await writeFile(path.join(target.directory, "incomplete"), "Source execution history was incomplete.\n", {
        mode: 0o600,
        flag: "wx",
      });
    }
    if (!latest.size) return;
    await mkdir(path.dirname(target.journal), { recursive: true, mode: 0o700 });
    const handle = await open(target.journal, "a", 0o600);
    try {
      index = 0;
      let batch = "";
      await this.scanJournal(async (entry) => {
        if (latest.get(entry.executionId) !== index++) return;
        if (!entry.anchorEntryId || !anchorIds.has(entry.anchorEntryId))
          throw new Error("Execution history changed during fork");
        const copy = { ...entry, sessionId: targetId, sequence: ++target.sequence };
        for (const key of ["arguments", "result", "output"] as const) {
          const ref = copy[key]?.ref;
          if (ref) copy[key] = await target.payload(await this.readContent(ref.hash, MAX_PAYLOAD_BYTES));
        }
        batch += JSON.stringify(copy) + "\n";
        if (batch.length >= 256 * 1024) {
          await handle.writeFile(batch);
          batch = "";
        }
      });
      const after = this.journalStat();
      if (
        !before ||
        !after ||
        forkFileIdentity(before) !== forkFileIdentity(after) ||
        before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs ||
        target.sequence !== latest.size
      )
        throw new Error("Execution history changed during fork");
      if (batch) await handle.writeFile(batch);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  async remove(): Promise<void> {
    await this.flush();
    await rm(this.journal, { force: true });
    await rm(this.directory, { force: true, recursive: true });
  }

  async exportBundle(): Promise<{ records: ToolExecutionRecord[]; content: Record<string, unknown> }> {
    const page = await this.readLatest({ limit: MAX_INDEX_RECORDS });
    if (!page.complete) throw new Error("Cannot export incomplete execution history");
    const content: Record<string, unknown> = {};
    let bytes = Buffer.byteLength(JSON.stringify(page.records));
    if (bytes > MAX_PAYLOAD_BYTES) throw new Error("Execution export exceeds the 32 MiB budget");
    for (const record of page.records)
      for (const payload of [record.arguments, record.result, record.output])
        if (payload?.ref && !(payload.ref.hash in content)) {
          bytes += payload.ref.bytes;
          if (bytes > MAX_PAYLOAD_BYTES) throw new Error("Execution export exceeds the 32 MiB budget");
          content[payload.ref.hash] = await this.readContent(payload.ref.hash, MAX_PAYLOAD_BYTES);
        }
    return { records: page.records, content };
  }

  private async recoverAppendBoundary(): Promise<void> {
    let handle;
    try {
      handle = await open(this.journal, "r+");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    try {
      const initial = await handle.stat({ bigint: true });
      const size = Number(initial.size);
      if (!size) return;
      const checkUnchanged = async () => {
        const current = await handle.stat({ bigint: true });
        if (current.size !== initial.size || current.mtimeNs !== initial.mtimeNs || current.ctimeNs !== initial.ctimeNs)
          throw new Error("Execution journal changed during recovery");
      };
      const last = Buffer.alloc(1);
      await readFullyAt(handle, last, size - 1);
      if (last[0] === 10) return;
      const length = Math.min(size, 1024 * 1024),
        tail = Buffer.alloc(length);
      await readFullyAt(handle, tail, size - length);
      const newline = tail.lastIndexOf(10),
        pending = tail.subarray(newline + 1);
      let valid = true;
      try {
        JSON.parse(pending.toString("utf8"));
      } catch {
        valid = false;
      }
      if (valid) {
        await checkUnchanged();
        const { bytesWritten } = await handle.write(Buffer.from("\n"), 0, 1, size);
        if (bytesWritten !== 1) throw new Error("Could not terminate execution journal record");
      } else {
        if (newline < 0 && size > length) throw new Error("Execution journal tail exceeds the recovery budget");
        await mkdir(path.join(this.directory, "recovery"), { recursive: true, mode: 0o700 });
        const backup = await open(path.join(this.directory, "recovery", `${randomUUID()}.partial`), "wx", 0o600);
        try {
          await backup.writeFile(pending);
          await backup.sync();
        } finally {
          await backup.close();
        }
        await checkUnchanged();
        await handle.truncate(size - length + newline + 1);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
}

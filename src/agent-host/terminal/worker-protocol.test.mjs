import assert from "node:assert/strict";
import test from "node:test";
import {
  TERMINAL_FRAME,
  TERMINAL_FRAME_MAX_BYTES,
  TerminalFrameDecoder,
  encodeTerminalFrame,
  encodeTerminalJson,
  parseTerminalJson,
} from "./worker-protocol.ts";

test("terminal frames survive arbitrary chunk boundaries", () => {
  const stream = Buffer.concat([
    encodeTerminalJson(TERMINAL_FRAME.resize, { cols: 80, rows: 24 }),
    encodeTerminalFrame(TERMINAL_FRAME.input, Buffer.from("中文\x03")),
    encodeTerminalFrame(TERMINAL_FRAME.close),
  ]);
  for (const size of [1, 3, 7, stream.length]) {
    const decoder = new TerminalFrameDecoder();
    const frames = [];
    for (let offset = 0; offset < stream.length; offset += size)
      frames.push(...decoder.push(stream.subarray(offset, offset + size)));
    assert.deepEqual(
      frames.map((frame) => frame.type),
      [TERMINAL_FRAME.resize, TERMINAL_FRAME.input, TERMINAL_FRAME.close],
    );
    assert.deepEqual(parseTerminalJson(frames[0]), { cols: 80, rows: 24 });
    assert.equal(frames[1].payload.toString("utf8"), "中文\x03");
  }
});

test("terminal frames reject unknown types and oversized payloads before buffering them", () => {
  assert.throws(() => encodeTerminalFrame(0x7f), /Unknown/u);
  assert.throws(() => encodeTerminalFrame(TERMINAL_FRAME.input, Buffer.alloc(TERMINAL_FRAME_MAX_BYTES + 1)), /large/u);
  assert.throws(() => new TerminalFrameDecoder().push(Buffer.from([0x7f, 0, 0, 0, 0])), /Invalid/u);
  const oversized = Buffer.alloc(5);
  oversized.writeUInt8(TERMINAL_FRAME.output, 0);
  oversized.writeUInt32BE(TERMINAL_FRAME_MAX_BYTES + 1, 1);
  assert.throws(() => new TerminalFrameDecoder().push(oversized), /Invalid/u);
});

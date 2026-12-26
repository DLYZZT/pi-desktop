// Load token and processor type augmentations from the installed Markdown stack.
import type {} from "micromark-extension-math";
import type {} from "remark-parse";
import type { Construct, State, Token } from "micromark-util-types";
import type { Processor } from "unified";

const BACKSLASH = 92;
const PAREN = 40;
const BRACKET = 91;

// Emit the same mathText tokens as remark-math. Working at the text-token
// layer keeps code, dollar math, escaped backslashes and link targets intact.
const tex: Construct = {
  tokenize(effects, ok, nok) {
    let opening: number;
    let slash: Token;
    let inData = false;
    let hasContent = false;
    const start: State = (code) => {
      effects.enter("mathText");
      effects.enter("mathTextSequence");
      effects.consume(code);
      return delimiter;
    };
    const delimiter: State = (code) => {
      if (code !== PAREN && code !== BRACKET) return nok(code);
      opening = code;
      effects.consume(code);
      effects.exit("mathTextSequence");
      return inside;
    };
    const inside: State = (code) => {
      if (code === null || code === 96) return nok(code);
      if (code === BACKSLASH) {
        if (inData) effects.exit("mathTextData");
        slash = effects.enter("mathTextData");
        effects.consume(code);
        return afterSlash;
      }
      if (!inData) effects.enter("mathTextData");
      inData = true;
      if (code > 32) hasContent = true;
      effects.consume(code);
      return inside;
    };
    const afterSlash: State = (code) => {
      // Reject a nested opener instead of scanning to the end repeatedly
      // for a long series of unfinished formulas.
      if (code === null || code === opening) return nok(code);
      if (code === (opening === PAREN ? 41 : 93)) {
        if (!hasContent) return nok(code);
        slash.type = "mathTextSequence";
        effects.consume(code);
        effects.exit("mathTextSequence");
        effects.exit("mathText");
        return ok;
      }
      inData = true;
      hasContent = true;
      if (code === BACKSLASH) {
        effects.consume(code);
        return inside;
      }
      return inside(code);
    };
    return start;
  },
};

type Node = {
  type: string;
  position?: { start: { offset?: number } };
  data?: { hProperties?: { className?: string[] } };
  children?: Node[];
};

export function remarkTex(this: Processor) {
  const data = this.data();
  (data.micromarkExtensions ??= []).push({ text: { [BACKSLASH]: tex } });
  return (tree: Node, file: { value: string | Uint8Array }) => {
    const source = file.value;
    if (typeof source !== "string" || !source.includes("\\[")) return;
    function visit(node: Node): void {
      const start = node.position?.start.offset;
      if (
        node.type === "inlineMath" &&
        start !== undefined &&
        source[start] === "\\" &&
        source[start + 1] === "[" &&
        node.data?.hProperties
      ) {
        node.data.hProperties.className = ["language-math", "math-display"];
      }
      for (const child of node.children ?? []) visit(child);
    }
    visit(tree);
  };
}

export function normalizeMarkdownSource(markdown: string): string {
  if (!/\$\$|\\\[|<svg\b/.test(markdown)) return markdown;
  const newline = markdown.includes("\r\n") ? "\r\n" : "\n";
  const lines = markdown.split(/\r?\n/);
  const output: string[] = [];
  let fence: { marker: string; size: number } | undefined;
  let dollars = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const marker = line.match(/^(?: {0,3}>[ \t]?)*[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1][0] === fence.marker && marker[1].length >= fence.size && !marker[2].trim())
        fence = undefined;
      output.push(line);
      continue;
    }
    if (dollars) {
      if (/^[ \t]*\$\$[ \t]*$/.test(line)) dollars = false;
      output.push(line);
      continue;
    }
    if (marker && !(marker[1][0] === "`" && marker[2].includes("`"))) {
      fence = { marker: marker[1][0], size: marker[1].length };
      output.push(line);
      continue;
    }
    // Standalone SVG markup uses the same isolated preview as an svg code fence.
    if (/^ {0,3}<svg(?:\s|>|$)/.test(line)) {
      let end = i;
      while (end < lines.length && !/<\/svg>\s*$/.test(lines[end])) {
        end++;
        if (/^[ \t]*(?:`{3,}|~{3,}|<svg\b)/.test(lines[end] ?? "")) break;
      }
      if (end < lines.length && /<\/svg>\s*$/.test(lines[end])) {
        output.push("~~~svg", lines.slice(i, end + 1).join(newline), "~~~");
        i = end;
        continue;
      }
    }
    // Blank lines would split a multiline display into separate Markdown
    // paragraphs. Only open a math fence if its closing line is already present.
    if (/^ {0,3}\\\[\s*$/.test(line)) {
      let end = i + 1;
      while (end < lines.length && !/^[ \t]*(?:\\[\[\]]|`{3,}|~{3,}|\$\$)/.test(lines[end])) end++;
      if (end < lines.length && /^[ \t]*\\\]\s*$/.test(lines[end])) {
        const pad = line.slice(0, line.indexOf("\\"));
        output.push(pad + "$$", lines.slice(i + 1, end).join(newline), pad + "$$");
        i = end;
        continue;
      }
    }
    const display = line.match(/^([ \t]{0,3})\$\$(.+)\$\$[ \t]*$/);
    if (display && display[2].trim()) {
      const pad = display[1];
      output.push(pad + "$$", pad + display[2].trim(), pad + "$$");
    } else if (/^[ \t]*\$\$[ \t]*$/.test(line)) {
      dollars = true;
      output.push(line);
    } else {
      output.push(line);
    }
  }
  return output.join(newline);
}

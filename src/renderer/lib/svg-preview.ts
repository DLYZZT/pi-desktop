const MAX_SVG_BYTES = 256 * 1024;

/**
 * An SVG is always loaded in image mode. Never insert model-supplied XML into
 * the page or pass it to the HTML preview. Reject active/non-local content
 * before decoding, including declarations that can expand entities.
 */
export function svgPreviewUrl(source: string): string | null {
  if (source.length > MAX_SVG_BYTES || new TextEncoder().encode(source).length > MAX_SVG_BYTES) return null;
  let xml = source.trim().replace(/^<\?xml\s[^?]*\?>\s*/i, "");
  if (!/^<svg(?:\s|>)/.test(xml) || !/<\/svg\s*>$/.test(xml)) return null;
  if (
    /<[!?](?!\-\-)|<(?:[\w.-]+:)?(?:script|foreignObject|iframe|object|embed|image|feImage|animate\w*|set|discard|audio|video)\b/i.test(
      xml,
    )
  )
    return null;
  if (/\son[\w:-]+\s*=|@import|(?:javascript|data|file)\s*:/i.test(xml)) return null;
  if (/(?:\s|:)(?:href|src)\s*=\s*["'](?!#)|url\(\s*(?!["']?#)/i.test(xml)) return null;
  // Inline SVG in HTML often omits the default XML namespace.
  if (!/^<svg\b[^>]*\sxmlns\s*=/.test(xml)) xml = xml.replace(/^<svg/, '<svg xmlns="http://www.w3.org/2000/svg"');
  try {
    return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(xml);
  } catch {
    return null;
  }
}

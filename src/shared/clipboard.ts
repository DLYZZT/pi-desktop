export async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);

  const previousFocus = document.activeElement;
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  try {
    ta.select();
    // execCommand reports failure through its return value, not by throwing.
    if (!document.execCommand("copy")) throw new Error("Copy to clipboard failed");
  } finally {
    const restoreFocus = document.activeElement === ta;
    ta.remove();
    if (restoreFocus && previousFocus instanceof HTMLElement) previousFocus.focus({ preventScroll: true });
  }
}

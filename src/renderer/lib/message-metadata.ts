export function formatTime(ts?: number): string | null {
  if (!ts) return null;
  const d = new Date(ts);
  const now = new Date();
  const isToday =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (isToday) return time;
  const date = d.toLocaleDateString([], {
    month: "short",
    day: "numeric",
    year: d.getFullYear() !== now.getFullYear() ? "numeric" : undefined,
  });
  return `${date} ${time}`;
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`;
  return `${Math.round(bytes / 1024 / 102.4) / 10} MB`;
}

/** A resumed view receives a cumulative snapshot. Only new characters were generated
 * during the measured interval. A shorter buffer starts a fresh sample on retries. */
export function createStreamRateEstimator() {
  let start: { chars: number; time: number } | undefined;
  let previous = 0;
  return (chars: number, time: number): number | null => {
    if (!start || chars < previous || time <= start.time) {
      start = chars ? { chars, time } : undefined;
    }
    previous = chars;
    if (!start || chars === start.chars || time - start.time < 500) return null;
    return ((chars - start.chars) / 4) * (1000 / (time - start.time));
  };
}

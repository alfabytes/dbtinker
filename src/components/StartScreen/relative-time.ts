export function formatRelativeTime(
  epochSecs: number,
  nowMs = Date.now(),
): string {
  const diffSecs = Math.max(0, Math.floor(nowMs / 1000) - epochSecs);
  if (diffSecs < 60) return "just now";
  const mins = Math.floor(diffSecs / 60);
  if (mins < 60) return mins === 1 ? "1 minute ago" : `${mins} minutes ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return hours === 1 ? "1 hour ago" : `${hours} hours ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return days === 1 ? "1 day ago" : `${days} days ago`;
  if (days < 365) {
    const months = Math.min(11, Math.floor(days / 30));
    return months === 1 ? "1 month ago" : `${months} months ago`;
  }
  const years = Math.floor(days / 365);
  return years === 1 ? "1 year ago" : `${years} years ago`;
}

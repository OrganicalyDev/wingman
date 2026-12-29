// Pure helpers for the Notes tab, kept out of overlay.ts so they can be tested alone.

/** `2026-12-29-2248` → `2026-12-29 22:48`; a collision suffix shows as ` (2)`. */
export function formatMeetingName(name: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})-(\d{2})(\d{2})(?:-(\d+))?$/.exec(name);
  if (!m) return name;
  return `${m[1]} ${m[2]}:${m[3]}${m[4] ? ` (${m[4]})` : ''}`;
}

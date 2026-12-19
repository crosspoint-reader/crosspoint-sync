export const SESSION_GAP = 300;
export type PageTimer = { start_time: number; duration: number; page: number; total_pages: number };

export function closedSessions(rows: PageTimer[], now: number) {
  const pages = rows.filter(p => p.duration > 0).sort((a, b) =>
    a.start_time - b.start_time || a.page - b.page || a.total_pages - b.total_pages);
  const groups = [];
  for (let i = 0; i < pages.length;) {
    const first = pages[i];
    let last = first;
    let end = first.start_time;
    let paused = 0;
    while (i < pages.length && pages[i].start_time <= end + SESSION_GAP) {
      last = pages[i++];
      paused += Math.max(0, last.start_time - end);
      end = Math.max(end, last.start_time + last.duration);
    }
    if (end + SESSION_GAP < now) groups.push({
      started_at: new Date(first.start_time * 1000).toISOString(),
      ended_at: new Date(end * 1000).toISOString(),
      paused_seconds: paused,
      percent_at_start: first.page / first.total_pages,
      percent_at_end: last.page / last.total_pages,
      format: 'ebook', publish_to_feed: false,
    });
  }
  return groups;
}

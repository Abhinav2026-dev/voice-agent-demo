// Is "now" inside an allowed calling window? window looks like "09:00-20:00". An empty window means no limit.
// LIMITATION: this uses ONE time zone for everyone. Real compliance needs the prospect's own local time.
function withinCallingHours(now, timeZone, window) {
  if (!window) return true;
  const m = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(window);
  if (!m) return true;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timeZone || 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(now);
  const hour = Number(parts.find((p) => p.type === 'hour').value) % 24;
  const minute = Number(parts.find((p) => p.type === 'minute').value);
  const current = hour * 60 + minute;
  return current >= Number(m[1]) * 60 + Number(m[2]) && current < Number(m[3]) * 60 + Number(m[4]);
}

module.exports = { withinCallingHours };

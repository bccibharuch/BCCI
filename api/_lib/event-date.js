// Events stay open throughout their calendar day in Bharuch.
export function isPastEvent(date, now = new Date()) {
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
  return typeof date === 'string' && date < today;
}

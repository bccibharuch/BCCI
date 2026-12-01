import { startMockRedis } from './mock-redis.mjs';
const mock = await startMockRedis();
process.env.UPSTASH_REDIS_REST_URL = mock.url;
process.env.UPSTASH_REDIS_REST_TOKEN = 't';
// Admin sessions are only honoured for addresses still on this list.
process.env.ADMIN_EMAILS = 'admin@bccibharuch.in';
// Short email deadline so the hung-SMTP case below finishes quickly.
process.env.EVENT_EMAIL_TIMEOUT_MS = '500';

let pass = 0, fail = 0;
const ck = (n, c, d = '') => {
  c ? (pass++, console.log('  PASS  ' + n)) : (fail++, console.log('  FAIL  ' + n + (d ? ' — ' + d : '')));
};

console.log('\nTask 2: Events REST API Endpoints');
console.log('─────────────────────────────────');

// Helper to simulate request/response against api/events handler
const eventsHandler = (await import(new URL('../api', import.meta.url).pathname + '/events.js')).default;
const { redis, KEYS } = await import(new URL('../api', import.meta.url).pathname + '/_lib/redis.js');
const { putEvent, getEventAttendees } = await import(new URL('../api', import.meta.url).pathname + '/_lib/records.js');
const { isPastEvent } = await import(new URL('../api', import.meta.url).pathname + '/_lib/event-date.js');

// Seed an admin session
const adminToken = 'test-admin-token-123';
await redis.set(KEYS.adminSession(adminToken), 'admin@bccibharuch.in', { ex: 3600 });

function mockReqRes({ method = 'GET', query = {}, body = {}, headers = {} }) {
  const req = {
    method,
    query,
    body,
    headers: { ...headers },
  };
  let statusCode = 200;
  let jsonResponse = null;
  const res = {
    status(c) { statusCode = c; return this; },
    json(d) { jsonResponse = d; return this; },
    setHeader() { return this; },
    end() { return this; },
  };
  return { req, res, getStatus: () => statusCode, getJson: () => jsonResponse };
}

// A past event stays available to administrators but cannot accept new registrations.
{
  ck('event date uses the Bharuch calendar day', isPastEvent('2026-12-01', new Date('2026-12-01T19:00:00Z')));
  ck('registration remains open throughout the event day', !isPastEvent('2026-12-02', new Date('2026-12-01T19:00:00Z')));
  const event = { id: 'EVT-PAST-TEST', title: 'Past event', date: '2000-01-01', time: '10:00', venue: 'Hall', mode: 'offline', pricingType: 'free', capacity: 10, registeredCount: 0 };
  await putEvent(event);
  const publicList = mockReqRes({ method: 'GET' });
  await eventsHandler(publicList.req, publicList.res);
  ck('public list excludes past events', !publicList.getJson().events.some(e => e.id === event.id));
  const adminList = mockReqRes({ method: 'GET', headers: { authorization: `Bearer ${adminToken}` } });
  await eventsHandler(adminList.req, adminList.res);
  ck('admin list retains past events', adminList.getJson().events.some(e => e.id === event.id));
  const registration = mockReqRes({ method: 'POST', query: { action: 'register' }, body: { eventId: event.id, name: 'Past Guest', email: 'past@example.com', phone: '9825012345' } });
  await eventsHandler(registration.req, registration.res);
  ck('past event registration is rejected', registration.getStatus() === 409);
  ck('past event registration does not consume a seat', (await getEventAttendees(event.id)).length === 0);
}

// 1. GET /api/events initially returns empty list
{
  const { req, res, getStatus, getJson } = mockReqRes({ method: 'GET' });
  await eventsHandler(req, res);
  ck('GET /api/events returns 200', getStatus() === 200);
  ck('GET /api/events returns array', Array.isArray(getJson()?.events));
}

// 2. POST /api/events without admin auth returns 401
{
  const { req, res, getStatus } = mockReqRes({
    method: 'POST',
    body: { title: 'Unauthorized Event', date: '2099-12-01', capacity: 50 },
  });
  await eventsHandler(req, res);
  ck('POST /api/events without auth returns 401', getStatus() === 401);
}

// 3. POST /api/events with admin auth and validation
let createdEventId = null;
{
  const { req, res, getStatus, getJson } = mockReqRes({
    method: 'POST',
    headers: { authorization: `Bearer ${adminToken}` },
    body: {
      title: 'BCCI Tech & Export Summit 2026',
      date: '2099-11-25',
      time: '11:00 AM - 04:00 PM',
      capacity: 2, // capacity 2
      pricingType: 'paid',
      fee: 500,
      mode: 'offline',
      venue: 'BCCI Convention Center, Bharuch',
      description: 'Exclusive trade & export summit for chemical & manufacturing industries.',
    },
  });
  await eventsHandler(req, res);
  ck('POST /api/events with admin auth returns 201', getStatus() === 201);
  ck('Created event has ID and title', getJson()?.event?.title === 'BCCI Tech & Export Summit 2026');
  createdEventId = getJson()?.event?.id;
}

// 4. GET /api/events now lists the created event with seatsLeft
{
  const { req, res, getJson } = mockReqRes({ method: 'GET' });
  await eventsHandler(req, res);
  const ev = getJson()?.events?.find(e => e.id === createdEventId);
  ck('Event present in listing', !!ev);
  ck('Initial seatsLeft equals capacity', ev?.seatsLeft === 2 && ev?.registeredCount === 0);
  ck('Paid event venue redacted on public GET', ev?.venue?.includes('Meeting details will be sent to registered attendees'));

  // Admin GET should reveal the real venue
  const adminGet = mockReqRes({ method: 'GET', headers: { authorization: `Bearer ${adminToken}` } });
  await eventsHandler(adminGet.req, adminGet.res);
  const adminEv = adminGet.getJson()?.events?.find(e => e.id === createdEventId);
  ck('Admin GET reveals real venue for paid event', adminEv?.venue === 'BCCI Convention Center, Bharuch');
}

// 4b. SEC-05: Virtual/Online event meeting URL is redacted on public GET
let onlineEventId = '';
{
  const { req, res, getStatus, getJson } = mockReqRes({
    method: 'POST',
    headers: { authorization: `Bearer ${adminToken}` },
    body: {
      title: 'BCCI Virtual Webinar on GST Updates',
      date: '2099-12-01',
      time: '03:00 PM - 05:00 PM',
      capacity: 100,
      pricingType: 'free',
      fee: 0,
      mode: 'online',
      venue: 'https://meet.google.com/audit-secret-room',
      description: 'Online GST awareness session for BCCI members.',
    },
  });
  await eventsHandler(req, res);
  ck('Admin can create online virtual event', getStatus() === 201);
  onlineEventId = getJson()?.event?.id;
}
{
  const { req, res, getJson } = mockReqRes({ method: 'GET' });
  await eventsHandler(req, res);
  const ev = getJson()?.events?.find(e => e.id === onlineEventId);
  ck('SEC-05: Public GET redacts online meeting URL', !ev?.venue?.includes('meet.google.com') && ev?.venue?.includes('Meeting details will be sent to registered attendees'));

  // Admin GET should reveal the real URL
  const adminGet = mockReqRes({ method: 'GET', headers: { authorization: `Bearer ${adminToken}` } });
  await eventsHandler(adminGet.req, adminGet.res);
  const adminEv = adminGet.getJson()?.events?.find(e => e.id === onlineEventId);
  ck('SEC-05: Admin GET reveals real virtual meeting URL', adminEv?.venue === 'https://meet.google.com/audit-secret-room');
}
{
  // The address typed into the form is unverified: the link goes to that inbox only.
  const r = mockReqRes({ method: 'POST', query: { action: 'register' }, headers: { 'x-forwarded-for': '192.0.2.61' },
    body: { eventId: onlineEventId, name: 'Link Hunter', email: 'link-hunter@example.com', phone: '9825012345' } });
  await eventsHandler(r.req, r.res);
  ck('Free online registration succeeds with a ticket', r.getStatus() === 200 && /^TKT-/.test(r.getJson()?.ticketId || ''), JSON.stringify(r.getJson()).slice(0, 160));
  ck('Free online registration response does not carry the meeting link', !JSON.stringify(r.getJson()).includes('meet.google.com'));
}

// 5. POST /api/events?action=register on paid event requires paymentRef
{
  const { req, res, getStatus, getJson } = mockReqRes({
    method: 'POST',
    query: { action: 'register' },
    body: {
      eventId: createdEventId,
      name: 'Ramesh Patel',
      email: 'ramesh@example.com',
      phone: '9825123456',
      company: 'Patel Exporters Ltd',
    },
  });
  await eventsHandler(req, res);
  ck('Paid event registration without paymentRef returns 400', getStatus() === 400);
  ck('Error mentions payment reference', getJson()?.error?.toLowerCase().includes('payment'));
}

// 5a. Emails that alias other Redis keys or mail routes are rejected
{
  const { req, res, getStatus } = mockReqRes({
    method: 'POST',
    query: { action: 'register' },
    body: { eventId: createdEventId, name: 'Evil Person', email: 'a,victim@example.com', phone: '9825123456', company: 'Evil Ltd', paymentRef: 'UPI/123456789' },
  });
  await eventsHandler(req, res);
  ck('Registration with an email containing a comma returns 400', getStatus() === 400);
}

// 5b. POST /api/events?action=register with paymentRef registers an attendee and generates ticket
let firstTicketId = null;
{
  const { req, res, getStatus, getJson } = mockReqRes({
    method: 'POST',
    query: { action: 'register' },
    body: {
      eventId: createdEventId,
      name: 'Ramesh Patel',
      email: 'ramesh@example.com',
      phone: '9825123456',
      company: 'Patel Exporters Ltd',
      paymentRef: 'UPI/982512345678',
    },
  });
  await eventsHandler(req, res);
  ck('Attendee registration returns 200', getStatus() === 200);
  ck('Registration confirms success', getJson()?.success === true);
  ck('SEC-04: Paid registration response does NOT expose ticketId', getJson()?.ticketId === undefined);
  ck('SEC-04: Paid attendee record does NOT expose ticketId', getJson()?.attendee?.ticketId === undefined);
  ck('Attendee record contains paymentRef', getJson()?.attendee?.paymentRef === 'UPI/982512345678');
  ck('SEC-04: Paid attendee is pending payment verification', getJson()?.attendee?.status === 'pending' && getJson()?.attendee?.paymentStatus === 'pending_verification');
  ck('SEC-04: Response message informs verification pending', getJson()?.message?.toLowerCase().includes('pending'));
  // No SMTP is configured here, so sendEmail() resolves { success: false }.
  ck('Unsent pending email is reported (emailSent: false)', getJson()?.emailSent === false);
  ck('Message admits the acknowledgement email was not confirmed', getJson()?.message?.includes('could not confirm'));
  ck('VULN-P4-01: Paid event registration redacts venue in response body', getJson()?.event?.venue?.includes('Meeting details will be sent to registered attendees'));
  ck('VULN-P4-01: Response does NOT leak secret venue before payment verification', !getJson()?.event?.venue?.includes('BCCI Convention Center, Bharuch'));

  // Admin retrieves attendees to verify ticketId is only accessible with admin authorization
  const adminAttendees = mockReqRes({
    method: 'GET',
    headers: { authorization: `Bearer ${adminToken}` },
    query: { id: createdEventId, includeAttendees: 'true' },
  });
  await eventsHandler(adminAttendees.req, adminAttendees.res);
  firstTicketId = adminAttendees.getJson()?.event?.attendees?.[0]?.ticketId;
  ck('SEC-04: Admin can retrieve attendee ticket ID for verification', !!firstTicketId);
}

// 5c. SEC-04: Secretariat payment confirmation workflow
{
  // Non-admin rejected
  const unauth = mockReqRes({
    method: 'POST',
    body: { action: 'confirm-payment', eventId: createdEventId, ticketId: firstTicketId },
  });
  await eventsHandler(unauth.req, unauth.res);
  ck('SEC-04: Non-admin cannot confirm payment → 401', unauth.getStatus() === 401);

  // Missing fields rejected
  const missing = mockReqRes({
    method: 'POST',
    headers: { authorization: `Bearer ${adminToken}` },
    body: { action: 'confirm-payment', eventId: createdEventId },
  });
  await eventsHandler(missing.req, missing.res);
  ck('SEC-04: Missing ticket ID rejected → 400', missing.getStatus() === 400);

  // Admin confirms payment
  const confirm = mockReqRes({
    method: 'POST',
    headers: { authorization: `Bearer ${adminToken}` },
    body: { action: 'confirm-payment', eventId: createdEventId, ticketId: firstTicketId },
  });
  await eventsHandler(confirm.req, confirm.res);
  ck('SEC-04: Admin confirms attendee payment → 200', confirm.getStatus() === 200);
  ck('SEC-04: Attendee status becomes confirmed', confirm.getJson()?.attendee?.status === 'confirmed');
  ck('SEC-04: Attendee paymentStatus becomes confirmed', confirm.getJson()?.attendee?.paymentStatus === 'confirmed');
  ck('Unsent E-Ticket is reported to the admin (emailSent: false)', confirm.getJson()?.emailSent === false);
  ck('Confirmation message does not claim the ticket was issued', !confirm.getJson()?.message?.includes('E-Ticket issued'));

  // VULN-P4-04: Replay confirmation is idempotent and marks alreadyConfirmed
  const replayConfirm = mockReqRes({
    method: 'POST',
    headers: { authorization: `Bearer ${adminToken}` },
    body: { action: 'confirm-payment', eventId: createdEventId, ticketId: firstTicketId },
  });
  await eventsHandler(replayConfirm.req, replayConfirm.res);
  ck('VULN-P4-04: Replay confirmation succeeds idempotently → 200', replayConfirm.getStatus() === 200);
  ck('VULN-P4-04: Replay confirmation flags alreadyConfirmed: true', replayConfirm.getJson()?.alreadyConfirmed === true);
  ck('VULN-P4-04: Message indicates already verified', replayConfirm.getJson()?.message?.includes('already verified'));
}

// 5d. SEC-04: Free event registration is instantly confirmed
{
  const freeReg = mockReqRes({
    method: 'POST',
    query: { action: 'register' },
    body: {
      eventId: onlineEventId,
      name: 'Free Attendee',
      email: 'freeattendee@example.com',
      phone: '9825111222',
      company: 'Free Corp',
    },
  });
  await eventsHandler(freeReg.req, freeReg.res);
  ck('Free event registration returns 200', freeReg.getStatus() === 200);
  ck('Free attendee status is confirmed immediately', freeReg.getJson()?.attendee?.status === 'confirmed');
  ck('Free attendee paymentStatus is confirmed immediately', freeReg.getJson()?.attendee?.paymentStatus === 'confirmed');
  ck('Unsent free-event ticket is reported (emailSent: false)', freeReg.getJson()?.emailSent === false);
  ck('Free-event message does not claim the ticket was emailed', !freeReg.getJson()?.message?.includes('has been sent'));
  ck('Ticket ID uses a 10-hex-char random suffix', /-[0-9A-F]{10}$/.test(freeReg.getJson()?.ticketId || ''), freeReg.getJson()?.ticketId);
}

// 6. Second registration succeeds with paymentRef (reaching capacity 2 of 2)
{
  const { req, res, getStatus } = mockReqRes({
    method: 'POST',
    query: { action: 'register' },
    body: {
      eventId: createdEventId,
      name: 'Deepak Shah',
      email: 'deepak@example.com',
      phone: '9825654321',
      company: 'Shah Chemicals',
      paymentRef: 'UPI/888777666555',
    },
  });
  await eventsHandler(req, res);
  ck('Second attendee registration returns 200', getStatus() === 200);
}

// 7. Third registration rejected with 409 (Capacity reached)
{
  const { req, res, getStatus, getJson } = mockReqRes({
    method: 'POST',
    query: { action: 'register' },
    body: {
      eventId: createdEventId,
      name: 'Third Person',
      email: 'third@example.com',
      phone: '9825999888',
      company: 'Third Corp',
      paymentRef: 'UPI/999888777666',
    },
  });
  await eventsHandler(req, res);
  ck('Registration beyond capacity returns 409', getStatus() === 409);
  ck('Error explains capacity reached', getJson()?.error?.includes('capacity'));
}

// 7b. Admin removes an attendee: the seat is freed and the next person fits
{
  const register = async (body, ip = '198.51.100.7') => {
    const r = mockReqRes({ method: 'POST', query: { action: 'register' }, body, headers: { 'x-forwarded-for': ip } });
    await eventsHandler(r.req, r.res);
    return r;
  };
  const remove = async (body, token) => {
    const r = mockReqRes({ method: 'POST', query: { action: 'remove-attendee' }, body, headers: token ? { authorization: `Bearer ${token}` } : {} });
    await eventsHandler(r.req, r.res);
    return r;
  };
  const stored = await redis.get(KEYS.eventAttendees(createdEventId));
  const deepak = (Array.isArray(stored) ? stored : JSON.parse(stored || '[]')).find(a => a.email === 'deepak@example.com');

  const anon = await remove({ eventId: createdEventId, ticketId: deepak?.ticketId });
  ck('remove-attendee without admin auth returns 401', anon.getStatus() === 401);
  const missing = await remove({ eventId: createdEventId, ticketId: 'TKT-NOPE' }, adminToken);
  ck('remove-attendee with an unknown ticket returns 404', missing.getStatus() === 404);
  const removed = await remove({ eventId: createdEventId, ticketId: deepak?.ticketId }, adminToken);
  ck('admin removes an attendee → 200', removed.getStatus() === 200, JSON.stringify(removed.getJson()));
  ck('removal frees a seat (registeredCount 2 → 1)', removed.getJson()?.event?.registeredCount === 1, JSON.stringify(removed.getJson()?.event?.registeredCount));
  const after = await redis.get(KEYS.eventAttendees(createdEventId));
  ck('removed attendee is gone from the list', !(Array.isArray(after) ? after : JSON.parse(after || '[]')).some(a => a.ticketId === deepak?.ticketId));
  const third = await register({ eventId: createdEventId, name: 'Third Person', email: 'third@example.com', phone: '9825999888', company: 'Third Corp', paymentRef: 'UPI/999888777666' });
  ck('the freed seat can be taken by the next registrant', third.getStatus() === 200, JSON.stringify(third.getJson()));
}

// 7d. Venue check-in desk
{
  const checkIn = async (body, token = adminToken) => {
    const r = mockReqRes({ method: 'POST', query: { action: 'check-in' }, body, headers: token ? { authorization: `Bearer ${token}` } : {} });
    await eventsHandler(r.req, r.res);
    return r;
  };
  const stored = await redis.get(KEYS.eventAttendees(createdEventId));
  const list = Array.isArray(stored) ? stored : JSON.parse(stored || '[]');
  const confirmedTicket = list.find(a => a.paymentStatus === 'confirmed')?.ticketId;
  const pendingTicket = list.find(a => a.paymentStatus === 'pending_verification')?.ticketId;

  const anon = await checkIn({ eventId: createdEventId, ticketId: confirmedTicket }, null);
  ck('check-in without admin auth returns 401', anon.getStatus() === 401);

  const garbage = await checkIn({ eventId: createdEventId, ticketId: 'https://evil.example/x' });
  ck('check-in rejects a QR that is not a ticket code (400)', garbage.getStatus() === 400 && garbage.getJson()?.code === 'invalid');

  const ok = await checkIn({ eventId: createdEventId, ticketId: confirmedTicket.toLowerCase(), method: 'scan' });
  ck('check-in of a verified ticket returns 200 (case-insensitive code)', ok.getStatus() === 200 && ok.getJson()?.alreadyCheckedIn === false, JSON.stringify(ok.getJson()));
  ck('check-in response carries name and time, not contact details',
    !!ok.getJson()?.attendee?.name && !!ok.getJson()?.attendee?.checkedInAt && ok.getJson()?.attendee?.email === undefined && ok.getJson()?.attendee?.phone === undefined);

  const twice = await checkIn({ eventId: createdEventId, ticketId: confirmedTicket });
  ck('second scan returns 200 with alreadyCheckedIn', twice.getStatus() === 200 && twice.getJson()?.alreadyCheckedIn === true);

  const pending = await checkIn({ eventId: createdEventId, ticketId: pendingTicket });
  ck('unverified paid ticket returns 409 payment_pending', pending.getStatus() === 409 && pending.getJson()?.code === 'payment_pending');
  ck('payment_pending response still names the attendee', !!pending.getJson()?.attendee?.name);

  const otherEvent = await checkIn({ eventId: createdEventId, ticketId: 'TKT-SOMEOTHER-AB12-0123456789' });
  ck('ticket for another event returns 404 wrong_event', otherEvent.getStatus() === 404 && otherEvent.getJson()?.code === 'wrong_event');

  const unknown = await checkIn({ eventId: createdEventId, ticketId: `TKT-${createdEventId.replace(/^EVT-/, '')}-0000000000` });
  ck('unknown ticket for this event returns 404 not_found', unknown.getStatus() === 404 && unknown.getJson()?.code === 'not_found');

  const undo = await checkIn({ eventId: createdEventId, ticketId: confirmedTicket, undo: true });
  ck('undo returns 200 and clears the time', undo.getStatus() === 200 && undo.getJson()?.attendee?.checkedInAt === null);

  const attendeesView = mockReqRes({ method: 'GET', query: { id: createdEventId, includeAttendees: 'true' }, headers: { authorization: `Bearer ${adminToken}` } });
  await checkIn({ eventId: createdEventId, ticketId: confirmedTicket, method: 'manual' });
  await eventsHandler(attendeesView.req, attendeesView.res);
  const row = attendeesView.getJson()?.event?.attendees?.find(a => a.ticketId === confirmedTicket);
  ck('admin attendee list shows check-in time and method', !!row?.checkedInAt && row?.checkInMethod === 'manual');

  const undoString = await checkIn({ eventId: createdEventId, ticketId: confirmedTicket, undo: 'true' });
  ck('undo sent as the string "true" still clears the check-in', undoString.getStatus() === 200 && undoString.getJson()?.attendee?.checkedInAt === null, JSON.stringify(undoString.getJson()));

  const confirmLower = mockReqRes({ method: 'POST', headers: { authorization: `Bearer ${adminToken}` },
    body: { action: 'confirm-payment', eventId: createdEventId, ticketId: pendingTicket.toLowerCase() } });
  await eventsHandler(confirmLower.req, confirmLower.res);
  ck('confirm-payment accepts a lower-case ticket code', confirmLower.getStatus() === 200, JSON.stringify(confirmLower.getJson()));
}

// 7e. Event capacity is validated, not silently replaced
{
  const create = async (capacity) => {
    const c = mockReqRes({ method: 'POST', headers: { authorization: `Bearer ${adminToken}` },
      body: { title: 'Capacity Check', date: '2099-12-15', time: '05:00 PM', capacity, pricingType: 'free', mode: 'offline', venue: 'BCCI Hall' } });
    await eventsHandler(c.req, c.res);
    return c;
  };
  ck('a garbled capacity is refused (400)', (await create('abc')).getStatus() === 400);
  ck('a zero capacity is refused (400)', (await create(0)).getStatus() === 400);
  const blank = await create('');
  ck('a blank capacity defaults to 100', blank.getStatus() === 201 && blank.getJson()?.event?.capacity === 100, JSON.stringify(blank.getJson()).slice(0, 160));
}

// 7c. Abuse limits: one network cannot fill an event, one address cannot be emailed endlessly
{
  const c = mockReqRes({
    method: 'POST',
    headers: { authorization: `Bearer ${adminToken}` },
    body: { title: 'Open Networking Evening', date: '2099-12-10', time: '06:00 PM', capacity: 100, pricingType: 'free', fee: 0, mode: 'offline', venue: 'Bharuch', description: 'Free networking evening for members and guests.' },
  });
  await eventsHandler(c.req, c.res);
  const openId = c.getJson()?.event?.id;
  const reg = async (email, ip) => {
    const r = mockReqRes({ method: 'POST', query: { action: 'register' }, headers: { 'x-forwarded-for': ip },
      body: { eventId: openId, name: 'Guest Person', email, phone: '9825012345', company: 'Guest Co' } });
    await eventsHandler(r.req, r.res);
    return r.getStatus();
  };
  const fromOneNetwork = [];
  for (let i = 1; i <= 21; i++) {
    fromOneNetwork.push(await reg(`guest${i}@example.com`, '192.0.2.50'));
    // Spread over the hour in real life: clear the separate 10-a-minute burst counter.
    await redis.del('bcci:rl:eventreg:ip:192.0.2.50');
  }
  ck('twenty registrations from one network for one event are accepted (a company\'s delegates)', fromOneNetwork.slice(0, 20).every(s => s === 200), JSON.stringify(fromOneNetwork));
  ck('the 21st from the same network is refused with 429', fromOneNetwork[20] === 429, JSON.stringify(fromOneNetwork));

  const sameAddress = [];
  for (let i = 1; i <= 6; i++) sameAddress.push(await reg('target@example.com', `192.0.2.${100 + i}`));
  ck('one address gets at most five attempts a day, the sixth is 429', sameAddress[5] === 429 && sameAddress[0] === 200, JSON.stringify(sameAddress));

  // Hours apart in real life: clear the burst and hourly counters, keep the daily one.
  const overTheDay = [];
  for (let i = 1; i <= 31; i++) {
    await redis.del('bcci:rl:eventreg:ip:192.0.2.70', `bcci:rl:eventreg:ip:192.0.2.70:event:${openId}`);
    overTheDay.push(await reg(`daily${i}@example.com`, '192.0.2.70'));
  }
  ck('one network gets at most thirty seats at an event in a day, the 31st is 429', overTheDay.slice(0, 30).every(s => s === 200) && overTheDay[30] === 429, JSON.stringify(overTheDay));
}

// 8a. Deleting waits its turn behind registration: while a registration (or
// payment confirmation, or check-in) holds the event lock, the delete is
// refused rather than racing it, so the event cannot be recreated.
{
  const { acquireLock, releaseLock } = await import(new URL('../api', import.meta.url).pathname + '/_lib/records.js');
  const held = await acquireLock(`eventreg:${createdEventId}`, 30);
  const { req, res, getStatus, getJson } = mockReqRes({
    method: 'DELETE',
    query: { id: createdEventId },
    headers: { authorization: `Bearer ${adminToken}` },
  });
  await eventsHandler(req, res);
  await releaseLock(`eventreg:${createdEventId}`, held);
  ck('DELETE while the event is being updated → 409, not a race', getStatus() === 409 && /being updated/.test(getJson()?.error || ''), `${getStatus()} ${JSON.stringify(getJson())}`);
  ck('…and the event is still there', !!(await redis.get(KEYS.event(createdEventId))));
}

// 8. Admin DELETE /api/events deletes the event
{
  const { req, res, getStatus } = mockReqRes({
    method: 'DELETE',
    query: { id: createdEventId },
    headers: { authorization: `Bearer ${adminToken}` },
  });
  await eventsHandler(req, res);
  ck('DELETE /api/events returns 200', getStatus() === 200);
}

// 9. After deletion, event is gone
{
  const { req, res, getJson } = mockReqRes({ method: 'GET' });
  await eventsHandler(req, res);
  const ev = getJson()?.events?.find(e => e.id === createdEventId);
  ck('Deleted event no longer in list', !ev);
}

// 9a. Function logs are kept by the host: registering and confirming a payment
// must log ticket and event IDs, never the attendee's address.
{
  const admin = { authorization: `Bearer ${adminToken}` };
  const make = async (body) => {
    const r = mockReqRes({ method: 'POST', headers: admin, body: { date: '2099-12-21', time: '11:00 AM', capacity: 5, mode: 'offline', venue: 'BCCI Hall', ...body } });
    await eventsHandler(r.req, r.res);
    return r.getJson()?.event?.id;
  };
  const freeId = await make({ title: 'Log Check Free', pricingType: 'free' });
  const paidId = await make({ title: 'Log Check Paid', pricingType: 'paid', fee: 500 });

  const logged = [];
  const originals = { log: console.log, warn: console.warn, error: console.error };
  for (const level of Object.keys(originals)) console[level] = (...args) => logged.push(args.join(' '));
  let confirmStatus;
  try {
    const free = mockReqRes({ method: 'POST', query: { action: 'register' }, headers: { 'x-forwarded-for': '192.0.2.88' },
      body: { eventId: freeId, name: 'Log Free', email: 'log-free@example.com', phone: '9825077777' } });
    await eventsHandler(free.req, free.res);
    const paid = mockReqRes({ method: 'POST', query: { action: 'register' }, headers: { 'x-forwarded-for': '192.0.2.88' },
      body: { eventId: paidId, name: 'Log Paid', email: 'log-paid@example.com', phone: '9825088888', paymentRef: 'UPI/LOGCHECK1' } });
    await eventsHandler(paid.req, paid.res);
    const list = mockReqRes({ method: 'GET', headers: admin, query: { id: paidId, includeAttendees: 'true' } });
    await eventsHandler(list.req, list.res);
    const ticketId = list.getJson()?.event?.attendees?.[0]?.ticketId;
    const confirm = mockReqRes({ method: 'POST', headers: admin, body: { action: 'confirm-payment', eventId: paidId, ticketId } });
    await eventsHandler(confirm.req, confirm.res);
    confirmStatus = confirm.getStatus();
  } finally {
    Object.assign(console, originals);
  }
  const leaked = logged.find((l) => /log-(free|paid)@example\.com/.test(l));
  ck('Log check: the paid ticket was confirmed', confirmStatus === 200, `got ${confirmStatus}`);
  ck('Registering and confirming a payment logs no attendee address', logged.length > 0 && !leaked, leaked);
}

// 10. A hung SMTP server must not hold the response past the email deadline:
// the attendee is already stored and needs their ticket ID back.
{
  const net = await import('node:net');
  const sockets = new Set();
  const silentSmtp = net.createServer((sock) => { sockets.add(sock); }); // accepts, never greets
  await new Promise((r) => silentSmtp.listen(0, '127.0.0.1', r));
  Object.assign(process.env, {
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(silentSmtp.address().port),
    SMTP_SECURE: 'false',
    SMTP_USER: 'test@bcci.in',
    SMTP_PASS: 'pw',
  });

  const created = mockReqRes({
    method: 'POST',
    headers: { authorization: `Bearer ${adminToken}` },
    body: { title: 'Hung SMTP Meetup', date: '2099-12-20', time: '10:00 AM', capacity: 5, pricingType: 'free', mode: 'offline', venue: 'BCCI Hall' },
  });
  await eventsHandler(created.req, created.res);
  const hungEventId = created.getJson()?.event?.id;

  const reg = mockReqRes({
    method: 'POST',
    query: { action: 'register' },
    body: { eventId: hungEventId, name: 'Hung Case', email: 'hung@example.com', phone: '9825011111' },
  });
  const started = Date.now();
  await eventsHandler(reg.req, reg.res);
  const elapsed = Date.now() - started;
  ck('Hung SMTP: registration responds within the email deadline', elapsed < 3000, `${elapsed}ms`);
  ck('Hung SMTP: registration still succeeds with its ticket ID', reg.getStatus() === 200 && /^TKT-/.test(reg.getJson()?.ticketId || ''), JSON.stringify(reg.getJson()).slice(0, 120));
  ck('Hung SMTP: response reports the email as unconfirmed', reg.getJson()?.emailSent === false);

  for (const sock of sockets) sock.destroy();
  silentSmtp.close();
}

console.log(`\n${'═'.repeat(52)}\n  ${pass} passed, ${fail} failed\n${'═'.repeat(52)}`);
mock.server.close();
process.exit(fail ? 1 : 0);

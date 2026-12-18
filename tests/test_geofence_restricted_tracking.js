const assert = require('assert');
const path = require('path');

require('../backend/node_modules/dotenv').config({
  path: path.resolve(__dirname, '../backend/.env')
});

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET =
  process.env.JWT_SECRET ||
  'test_jwt_secret_must_be_minimum_32_characters_long!';

const express = require('../backend/node_modules/express');
const cookieParser = require('../backend/node_modules/cookie-parser');
const jwt = require('../backend/node_modules/jsonwebtoken');
const { chromium } = require('@playwright/test');

const db = require('../backend/database');
const { getKolkataDate } = require('../backend/utils/time');
const attendanceController = require('../backend/controllers/attendanceController');
const reportController = require('../backend/controllers/reportController');
const authRoutes = require('../backend/routes/authRoutes');
const attendanceRoutes = require('../backend/routes/attendanceRoutes');
const requestRoutes = require('../backend/routes/requestRoutes');
const reportRoutes = require('../backend/routes/reportRoutes');
const auth = require('../backend/middleware/authMiddleware');
const roleMiddleware = require('../backend/middleware/roleMiddleware');

// Existing preserved campus circular geofence from env/defaults (must NOT have drifted)
const CAMPUS_LAT = process.env.CAMPUS_LAT ? parseFloat(process.env.CAMPUS_LAT) : 16.426026;
const CAMPUS_LNG = process.env.CAMPUS_LNG ? parseFloat(process.env.CAMPUS_LNG) : 74.589250;
const INSIDE_LAT_2 = CAMPUS_LAT + 0.000500; // ~55m north inside 300m circle
const INSIDE_LNG_2 = CAMPUS_LNG + 0.000300;
const OUTSIDE_LAT = CAMPUS_LAT + 0.005000;  // ~555m north outside 300m circle
const OUTSIDE_LNG = CAMPUS_LNG;

function startTestServer() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());

  app.get('/api/auth/verify-token', auth, (req, res) => {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    res.json({
      user: {
        ...user,
        instituteId: req.user.instituteId || user.institute_id || null
      }
    });
  });

  app.use('/api/auth', authRoutes);
  app.use('/api/attendance', attendanceRoutes);
  app.use('/api/requests', requestRoutes);
  app.use('/api/reports', reportRoutes);
  app.get('/api/staff-count', auth, roleMiddleware(['admin', 'hoi', 'principal']), reportController.getStaffCount);
  app.get('/api/staff', auth, roleMiddleware(['admin', 'hoi', 'principal']), reportController.getStaffList);
  app.post('/api/employee/location', auth, attendanceController.updateLocation);
  app.get('/api/admin/employee-locations', auth, roleMiddleware(['admin', 'hoi', 'principal']), attendanceController.getEmployeeLocations);
  app.get('/api/admin/employee-locations/:userId/history', auth, roleMiddleware(['admin', 'hoi', 'principal']), attendanceController.getEmployeeLocationHistory);

  const distDir = path.resolve(__dirname, '../frontend/dist');
  app.use(express.static(distDir));
  app.use((req, res) => {
    res.sendFile(path.join(distDir, 'index.html'));
  });

  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function attachApiProxy(page, serverUrl, logTracker) {
  await page.addInitScript(({ localUrl }) => {
    const origFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const urlStr = typeof input === 'string' ? input : input?.url;
      if (urlStr && urlStr.includes('/api/attendance/stream')) {
        return origFetch(`${localUrl}/api/attendance/stream`, init);
      }
      return origFetch(input, init);
    };
  }, { localUrl: serverUrl });

  await page.route('**/api/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname.endsWith('/attendance/stream')) {
      return route.continue();
    }

    const reqMethod = route.request().method();
    const rawBody = ['GET', 'HEAD'].includes(reqMethod) ? undefined : route.request().postData();
    if (logTracker && u.pathname.endsWith('/employee/location')) {
      logTracker.locationRequests.push({
        method: reqMethod,
        body: rawBody ? JSON.parse(rawBody) : null
      });
    }
    if (logTracker && u.pathname.endsWith('/attendance/auto-punch-out')) {
      logTracker.autoPunchOutRequests.push({
        method: reqMethod,
        body: rawBody ? JSON.parse(rawBody) : null
      });
    }

    const target = `${serverUrl}${u.pathname}${u.search}`;
    const headers = { ...route.request().headers() };
    delete headers.host;

    const fetchRes = await fetch(target, {
      method: reqMethod,
      headers,
      body: rawBody
    });
    const body = Buffer.from(await fetchRes.arrayBuffer());
    await route.fulfill({
      status: fetchRes.status,
      contentType: fetchRes.headers.get('content-type') || 'application/json',
      body
    });
  });
}

async function installGeolocationWatcherSpy(context) {
  await context.addInitScript(() => {
    window.__geoSpy = {
      activeWatches: new Set(),
      totalWatchCalls: 0,
      totalClearCalls: 0,
      maxAgeValues: []
    };

    const geo = navigator.geolocation;
    if (!geo) return;

    const origWatch = geo.watchPosition.bind(geo);
    const origClear = geo.clearWatch.bind(geo);
    const origGetCurrent = geo.getCurrentPosition.bind(geo);

    geo.watchPosition = (success, error, options) => {
      window.__geoSpy.totalWatchCalls += 1;
      if (options && 'maximumAge' in options) {
        window.__geoSpy.maxAgeValues.push(options.maximumAge);
      }
      const id = origWatch(success, error, options);
      window.__geoSpy.activeWatches.add(id);
      return id;
    };

    geo.clearWatch = (id) => {
      window.__geoSpy.totalClearCalls += 1;
      window.__geoSpy.activeWatches.delete(id);
      return origClear(id);
    };

    geo.getCurrentPosition = (success, error, options) => {
      if (options && 'maximumAge' in options) {
        window.__geoSpy.maxAgeValues.push(options.maximumAge);
      }
      return origGetCurrent(success, error, options);
    };
  });
}

async function runTests() {
  console.log('='.repeat(80));
  console.log('GEOFENCE-RESTRICTED GPS TRACKING VERIFICATION SUITE');
  console.log('='.repeat(80));

  // Verify campus boundary constants were NOT changed
  assert.strictEqual(attendanceController.GEOFENCE_RADIUS_METERS, 300);
  assert.strictEqual(attendanceController.CAMPUS_LAT, CAMPUS_LAT);
  assert.strictEqual(attendanceController.CAMPUS_LNG, CAMPUS_LNG);

  const today = getKolkataDate();
  const suffix = Date.now().toString().slice(-6);
  const phones = {
    apiStaff: `97110${suffix.slice(-5)}`,
    e2eStaff: `97220${suffix.slice(-5)}`,
    logoutStaff: `97330${suffix.slice(-5)}`,
    admin: `97440${suffix.slice(-5)}`
  };

  let createdIds = [];
  let srv = null;
  let browser = null;

  try {
    db.prepare("DELETE FROM users WHERE employee_id LIKE 'EMP-GONLY-%'").run();

    const insertUser = db.prepare(`
      INSERT INTO users (employee_id, name, phone, role, department, employment_type, status, institute_id)
      VALUES (?, ?, ?, ?, 'CS', 'Full-Time', 'active', 1)
    `);

    const apiStaffId = insertUser.run(`EMP-GONLY-1-${suffix}`, 'GOnly API Staff', phones.apiStaff, 'staff').lastInsertRowid;
    const e2eStaffId = insertUser.run(`EMP-GONLY-2-${suffix}`, 'GOnly E2E Staff', phones.e2eStaff, 'staff').lastInsertRowid;
    const logoutStaffId = insertUser.run(`EMP-GONLY-3-${suffix}`, 'GOnly Logout Staff', phones.logoutStaff, 'staff').lastInsertRowid;
    const adminId = insertUser.run(`EMP-GONLY-ADM-${suffix}`, 'GOnly Admin', phones.admin, 'admin').lastInsertRowid;
    createdIds = [apiStaffId, e2eStaffId, logoutStaffId, adminId];

    srv = await startTestServer();
    const apiStaffToken = jwt.sign({ id: apiStaffId, role: 'staff', phone: phones.apiStaff }, process.env.JWT_SECRET, { expiresIn: '2h' });
    const e2eStaffToken = jwt.sign({ id: e2eStaffId, role: 'staff', phone: phones.e2eStaff }, process.env.JWT_SECRET, { expiresIn: '2h' });
    const logoutStaffToken = jwt.sign({ id: logoutStaffId, role: 'staff', phone: phones.logoutStaff }, process.env.JWT_SECRET, { expiresIn: '2h' });
    const adminToken = jwt.sign({ id: adminId, role: 'admin', phone: phones.admin }, process.env.JWT_SECRET, { expiresIn: '2h' });

    // ------------------------------------------------------------------------
    // PART 1: Backend API strict geofence enforcement checks
    // ------------------------------------------------------------------------
    // Reject punch-in outside campus
    const outPunchInRes = await fetch(`${srv.url}/api/attendance/punch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiStaffToken}` },
      body: JSON.stringify({ lat: OUTSIDE_LAT, lng: OUTSIDE_LNG, accuracy: 10 })
    });
    assert.strictEqual(outPunchInRes.status, 400, 'Punch-in outside campus must be rejected');

    // Allow punch-in inside campus
    const inPunchInRes = await fetch(`${srv.url}/api/attendance/punch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiStaffToken}` },
      body: JSON.stringify({ lat: CAMPUS_LAT, lng: CAMPUS_LNG, accuracy: 10 })
    });
    assert.strictEqual(inPunchInRes.status, 200, 'Punch-in inside campus must succeed');

    // Allow live inside location update
    const inMoveRes = await fetch(`${srv.url}/api/employee/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiStaffToken}` },
      body: JSON.stringify({ lat: INSIDE_LAT_2, lng: INSIDE_LNG_2, accuracy: 12 })
    });
    assert.strictEqual(inMoveRes.status, 200, 'Inside campus movement update must succeed');

    // Safely ignore inaccurate outside spike (> 80m) without corrupting inside tracking
    const noisyOutsideRes = await fetch(`${srv.url}/api/employee/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiStaffToken}` },
      body: JSON.stringify({ lat: OUTSIDE_LAT, lng: OUTSIDE_LNG, accuracy: 150 })
    });
    assert.strictEqual(noisyOutsideRes.status, 400);
    assert.strictEqual((await noisyOutsideRes.json()).ignored, true);

    // Reject accurate outside update immediately (403) & mark outside / tracking stopped
    const accurateOutsideRes = await fetch(`${srv.url}/api/employee/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiStaffToken}` },
      body: JSON.stringify({ lat: OUTSIDE_LAT, lng: OUTSIDE_LNG, accuracy: 12 })
    });
    assert.strictEqual(accurateOutsideRes.status, 403, 'Outside campus update must be rejected with 403');
    const accurateOutsideJson = await accurateOutsideRes.json();
    assert.strictEqual(accurateOutsideJson.trackingStopped, true);

    // Subsequent update even back inside BEFORE fresh punch-in must be REJECTED (403) because latest validated state was outside/stopped!
    const followUpAfterOutside = await fetch(`${srv.url}/api/employee/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiStaffToken}` },
      body: JSON.stringify({ lat: CAMPUS_LAT, lng: CAMPUS_LNG, accuracy: 10 })
    });
    assert.strictEqual(followUpAfterOutside.status, 403, 'Backend must reject updates once latest validated state is outside / tracking stopped');

    // Verify Admin API does NOT return apiStaffId as active live location, and marks OUTSIDE CAMPUS / TRACKING STOPPED in last known
    const apiLocCheck = await (await fetch(`${srv.url}/api/admin/employee-locations`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).json();
    assert(!apiLocCheck.employees.some((e) => e.userId === apiStaffId), 'Outside-stopped staff must NOT be returned as live inside tracker');
    const stoppedEntry = apiLocCheck.completedEmployees.find((e) => e.userId === apiStaffId);
    assert(stoppedEntry, 'Stopped/outside staff should appear in completed/stopped list with Last Known state');
    assert.strictEqual(stoppedEntry.isTracking, false);
    assert.strictEqual(stoppedEntry.isLastKnown, true);
    assert.strictEqual(stoppedEntry.isInsideCampus, false);
    assert.strictEqual(stoppedEntry.trackingLabel, 'OUTSIDE CAMPUS • TRACKING STOPPED');
    console.log('[PASS] 1. Backend geofence restriction, noisy-spike rejection, outside-campus 403 rejection, and live/last-known separation verified');

    // ------------------------------------------------------------------------
    // PART 2: Browser E2E Full Lifecycle Verification
    // ------------------------------------------------------------------------
    browser = await chromium.launch({ headless: true });

    // Open Admin Reports + Live Map BEFORE staff events to confirm automatic updates
    const adminCtx = await browser.newContext({ viewport: { width: 1280, height: 850 } });
    const adminReportsPage = await adminCtx.newPage();
    await attachApiProxy(adminReportsPage, srv.url, null);
    await adminReportsPage.addInitScript(({ token, user }) => {
      localStorage.setItem('token', token);
      localStorage.setItem('user', JSON.stringify(user));
    }, { token: adminToken, user: { id: adminId, name: 'GOnly Admin', role: 'admin' } });
    await adminReportsPage.goto(`${srv.url}/reports`, { waitUntil: 'domcontentloaded' });
    await adminReportsPage.waitForSelector(`[data-testid="daily-row-${e2eStaffId}"]`, { timeout: 10000 });

    const adminMapPage = await adminCtx.newPage();
    await attachApiProxy(adminMapPage, srv.url, null);
    await adminMapPage.goto(`${srv.url}/admin/tracking`, { waitUntil: 'domcontentloaded' });
    await adminMapPage.waitForSelector('text=Employee Location Tracking', { timeout: 10000 });

    // Launch E2E Staff context INSIDE campus
    const staffCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      permissions: ['geolocation'],
      geolocation: { latitude: CAMPUS_LAT, longitude: CAMPUS_LNG, accuracy: 10 }
    });
    await installGeolocationWatcherSpy(staffCtx);
    const staffTracker = { locationRequests: [], autoPunchOutRequests: [] };
    const staffPage = await staffCtx.newPage();
    await attachApiProxy(staffPage, srv.url, staffTracker);
    await staffPage.addInitScript(({ token, user }) => {
      localStorage.setItem('token', token);
      localStorage.setItem('user', JSON.stringify(user));
    }, { token: e2eStaffToken, user: { id: e2eStaffId, name: 'GOnly E2E Staff', role: 'staff', phone: phones.e2eStaff, employee_id: `EMP-GONLY-2-${suffix}` } });

    await staffPage.goto(`${srv.url}/dashboard`, { waitUntil: 'domcontentloaded' });
    await staffPage.waitForSelector('text=Not Punched In', { timeout: 10000 });

    // Before punch-in: NO continuous watchPosition active!
    const prePunchSpy = await staffPage.evaluate(() => ({
      activeCount: window.__geoSpy.activeWatches.size,
      totalWatches: window.__geoSpy.totalWatchCalls,
      maxAges: window.__geoSpy.maxAgeValues
    }));
    assert.strictEqual(prePunchSpy.activeCount, 0, 'Continuous watchPosition must NOT run before punch-in');
    assert(prePunchSpy.maxAges.every((m) => m === 0), `All GPS reads must use maximumAge: 0 (no cache), saw ${JSON.stringify(prePunchSpy.maxAges)}`);

    // Perform OTP Punch-In via real controller / UI flow? Wait: AttendancePanel Verify OTP hits SMS unless seeded OTP row -> seed an OTP or wait: let's test direct UI punch-in by verifying OTP in SQLite!
    const crypto = require('crypto');
    const rawOtp = '445566';
    const otpHash = crypto.createHash('sha256').update(rawOtp).digest('hex');
    const expIso = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    db.prepare('INSERT INTO attendance_otps (employee_id, otp, expires_at) VALUES (?, ?, ?)').run(`EMP-GONLY-2-${suffix}`, otpHash, expIso);

    // Click Punch In -> open OTP modal (mock /attendance/send-otp lightly? Actually send-otp will run real SMS if not careful — let's click UI modal cleanly by routing ONLY send-otp if needed, or even better test verify-otp directly OR route send-otp cleanly in test!). Let's check: does send-otp require XSMS? Preflight said XSMS creds exist, better not spend real SMS credit during automated test! Let's intercept /api/attendance/send-otp in Playwright test ONLY to avoid real SMS credit!
    await staffPage.route('**/api/attendance/send-otp', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, message: 'Test OTP ready' }) });
    });

    await staffPage.click('button:has-text("Punch In (Verify & Begin)")');
    await staffPage.waitForSelector('input[placeholder="------"]', { timeout: 5000 });
    await staffPage.fill('input[placeholder="------"]', rawOtp);
    await staffPage.click('button:has-text("Verify & Punch In")');

    // 1. Inside circle -> punch in -> GPS tracking starts!
    await staffPage.waitForSelector('text=Duty Tracking Active', { timeout: 10000 });
    await staffPage.waitForTimeout(500);
    const activeSpy = await staffPage.evaluate(() => ({
      activeCount: window.__geoSpy.activeWatches.size,
      totalWatches: window.__geoSpy.totalWatchCalls
    }));
    assert(activeSpy.activeCount >= 1, 'watchPosition must start immediately after validated inside punch-in');
    assert(staffTracker.locationRequests.length >= 1, 'Initial inside location sent after punch-in');

    // Move inside campus -> location transmitted
    await staffCtx.setGeolocation({ latitude: INSIDE_LAT_2, longitude: INSIDE_LNG_2, accuracy: 12 });
    await staffPage.waitForTimeout(700);
    assert(
      staffTracker.locationRequests.some((r) => r.body && Math.abs(r.body.lat - INSIDE_LAT_2) < 0.0002),
      'Inside-campus movement must transmit to backend'
    );

    // Confirm staff appears in Admin Live Map ("Live Inside")
    await adminMapPage.waitForSelector('text=GOnly E2E Staff', { timeout: 10000 });
    console.log('[PASS] 2. Inside circle punch-in starts watchPosition, transmits inside moves, and updates Admin Live Map');

    // 2 & 3. Move OUTSIDE circle -> GPS tracking stops immediately + ZERO outside coords sent to /employee/location!
    const locationCallsBeforeExit = staffTracker.locationRequests.length;
    await staffCtx.setGeolocation({ latitude: OUTSIDE_LAT, longitude: OUTSIDE_LNG, accuracy: 12 });
    await staffPage.waitForSelector('text=Shift Completed', { timeout: 10000 });
    await staffPage.waitForTimeout(600);

    // Duty Tracking Active banner gone, watchPosition cleared!
    assert.strictEqual(await staffPage.locator('text=Duty Tracking Active').count(), 0, 'Tracking beacon must vanish outside campus');
    const postExitSpy = await staffPage.evaluate(() => ({
      activeCount: window.__geoSpy.activeWatches.size,
      clearCalls: window.__geoSpy.totalClearCalls
    }));
    assert.strictEqual(postExitSpy.activeCount, 0, 'clearWatch must terminate all active GPS watchers immediately upon exit');
    assert(postExitSpy.clearCalls >= 1, 'clearWatch must be called on outside exit');

    // Verify zero outside coordinates were sent to /employee/location, and /auto-punch-out fired once!
    const extraLocCalls = staffTracker.locationRequests.slice(locationCallsBeforeExit);
    assert.strictEqual(extraLocCalls.length, 0, `Backend /employee/location must receive ZERO updates upon/after exit, got ${JSON.stringify(extraLocCalls)}`);
    assert.strictEqual(staffTracker.autoPunchOutRequests.length, 1, 'auto-punch-out must trigger exactly once');
    assert.strictEqual(await staffPage.evaluate(() => Boolean(localStorage.getItem('token'))), true, 'Staff must stay logged in');

    // 4. Verify Admin Reports SSE updates automatically & Admin Map shows OUTSIDE CAMPUS / TRACKING STOPPED / Last Known
    const dbRowE2E = db.prepare('SELECT * FROM attendance WHERE user_id = ? AND date = ?').get(e2eStaffId, today);
    assert(dbRowE2E && dbRowE2E.punch_out_time, 'Auto punch-out timestamp saved permanently');
    await adminReportsPage.waitForFunction(
      ({ rowId, outTime }) => {
        const row = document.querySelector(`[data-testid="daily-row-${rowId}"]`);
        return row && row.innerText.includes(outTime);
      },
      { rowId: e2eStaffId, outTime: dbRowE2E.punch_out_time },
      { timeout: 8000 }
    );

    // In Admin Live Map, switch to Stopped / Last Known -> verify OUTSIDE CAMPUS & TRACKING STOPPED + NOT in Live Inside
    await adminMapPage.waitForTimeout(800);
    await adminMapPage.click('[data-testid="tracking-filter-completed"]');
    await adminMapPage.waitForSelector('text=GOnly E2E Staff', { timeout: 8000 });
    const mapPageText = await adminMapPage.textContent('body');
    assert(mapPageText.includes('OUTSIDE CAMPUS'), 'Admin map must display OUTSIDE CAMPUS');
    assert(mapPageText.includes('TRACKING STOPPED'), 'Admin map must display TRACKING STOPPED');
    assert(mapPageText.includes('Last Known'), 'Admin map must distinguish Last Known from Current Live Location');
    console.log('[PASS] 3 & 4. Moving outside stops watchPosition immediately, sends 0 outside telemetry, triggers auto-punch-out, and updates Admin Live Map to OUTSIDE CAMPUS / TRACKING STOPPED');

    // 5. Return INSIDE campus -> tracking MUST NOT restart automatically (even across page reload!)
    const callsBeforeReentry = staffTracker.locationRequests.length;
    await staffCtx.setGeolocation({ latitude: CAMPUS_LAT, longitude: CAMPUS_LNG, accuracy: 10 });
    await staffPage.reload({ waitUntil: 'domcontentloaded' });
    await staffPage.waitForSelector('text=Shift Completed', { timeout: 8000 });
    await staffPage.waitForTimeout(600);
    assert.strictEqual(await staffPage.locator('text=Duty Tracking Active').count(), 0, 'Returning inside after auto-punch-out must NOT restart tracking automatically');
    assert.strictEqual(
      await staffPage.evaluate(() => window.__geoSpy.activeWatches.size),
      0,
      'Re-entry inside must NOT start watchPosition automatically'
    );
    assert.strictEqual(staffTracker.locationRequests.length, callsBeforeReentry, 'No location updates sent on re-entry');
    console.log('[PASS] 5. Re-entering campus keeps Shift Completed and never restarts tracking automatically');

    // 6. Fresh punch-in inside circle (simulating next shift / new fresh attendance session) -> validates location & starts tracking again!
    db.prepare('DELETE FROM employee_location_history WHERE user_id = ?').run(e2eStaffId);
    db.prepare('DELETE FROM employee_locations WHERE user_id = ?').run(e2eStaffId);
    db.prepare('DELETE FROM attendance WHERE user_id = ?').run(e2eStaffId);

    const rawOtp2 = '778899';
    db.prepare('INSERT INTO attendance_otps (employee_id, otp, expires_at) VALUES (?, ?, ?)').run(
      `EMP-GONLY-2-${suffix}`,
      crypto.createHash('sha256').update(rawOtp2).digest('hex'),
      new Date(Date.now() + 5 * 60 * 1000).toISOString()
    );
    await staffPage.reload({ waitUntil: 'domcontentloaded' });
    await staffPage.waitForSelector('button:has-text("Punch In (Verify & Begin)")', { timeout: 8000 });
    await staffPage.click('button:has-text("Punch In (Verify & Begin)")');
    await staffPage.waitForSelector('input[placeholder="------"]', { timeout: 5000 });
    await staffPage.fill('input[placeholder="------"]', rawOtp2);
    await staffPage.click('button:has-text("Verify & Punch In")');
    await staffPage.waitForSelector('text=Duty Tracking Active', { timeout: 10000 });
    assert(
      (await staffPage.evaluate(() => window.__geoSpy.activeWatches.size)) >= 1,
      'Fresh manual punch-in inside circle must start watchPosition tracking again'
    );
    await staffCtx.close();
    console.log('[PASS] 6. Fresh punch-in inside circle re-validates fresh GPS and starts tracking cleanly');

    // 7. Logout -> GPS tracking stops immediately!
    const logoutCtx = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      permissions: ['geolocation'],
      geolocation: { latitude: CAMPUS_LAT, longitude: CAMPUS_LNG, accuracy: 10 }
    });
    await installGeolocationWatcherSpy(logoutCtx);
    const logoutTracker = { locationRequests: [], autoPunchOutRequests: [] };
    const logoutPage = await logoutCtx.newPage();
    await attachApiProxy(logoutPage, srv.url, logoutTracker);

    // Seed active session for logoutStaffId
    await fetch(`${srv.url}/api/attendance/punch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${logoutStaffToken}` },
      body: JSON.stringify({ lat: CAMPUS_LAT, lng: CAMPUS_LNG, accuracy: 10 })
    });

    await logoutPage.addInitScript(({ token, user }) => {
      localStorage.setItem('token', token);
      localStorage.setItem('user', JSON.stringify(user));
    }, { token: logoutStaffToken, user: { id: logoutStaffId, name: 'GOnly Logout Staff', role: 'staff', phone: phones.logoutStaff, employee_id: `EMP-GONLY-3-${suffix}` } });

    await logoutPage.goto(`${srv.url}/dashboard`, { waitUntil: 'domcontentloaded' });
    await logoutPage.waitForSelector('text=Duty Tracking Active', { timeout: 10000 });
    assert((await logoutPage.evaluate(() => window.__geoSpy.activeWatches.size)) >= 1);

    // Trigger Logout button
    await logoutPage.click('button:has-text("Logout")');
    await logoutPage.waitForFunction(() => !localStorage.getItem('token'), { timeout: 8000 });
    await logoutPage.waitForTimeout(300);
    assert.strictEqual(await logoutPage.evaluate(() => window.__geoSpy.activeWatches.size), 0, 'Logout must stop all GPS watchPosition watchers');
    assert.strictEqual(await logoutPage.locator('text=Duty Tracking Active').count(), 0);
    await logoutCtx.close();
    console.log('[PASS] 7. Logout stops all GPS tracking watchers immediately');

    await adminCtx.close();
    console.log('ALL GEOFENCE-RESTRICTED GPS TRACKING TESTS PASSED!');
  } finally {
    if (browser) await browser.close();
    if (srv && srv.server) srv.server.close();
    for (const uid of createdIds) {
      try {
        db.prepare('DELETE FROM employee_location_history WHERE user_id = ?').run(uid);
        db.prepare('DELETE FROM employee_locations WHERE user_id = ?').run(uid);
        db.prepare('DELETE FROM attendance WHERE user_id = ?').run(uid);
        db.prepare('DELETE FROM attendance_otps WHERE employee_id LIKE ?').run(`EMP-GONLY-%${uid ? '' : ''}`);
        db.prepare('DELETE FROM users WHERE id = ?').run(uid);
      } catch { }
    }
    db.prepare("DELETE FROM attendance_otps WHERE employee_id LIKE 'EMP-GONLY-%'").run();
  }
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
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
const { getKolkataDate, getKolkataTimeString } = require('../backend/utils/time');
const attendanceController = require('../backend/controllers/attendanceController');
const reportController = require('../backend/controllers/reportController');
const attendanceRoutes = require('../backend/routes/attendanceRoutes');
const reportRoutes = require('../backend/routes/reportRoutes');
const requestRoutes = require('../backend/routes/requestRoutes');
const auth = require('../backend/middleware/authMiddleware');
const roleMiddleware = require('../backend/middleware/roleMiddleware');

const INSIDE_LAT = 16.426026;
const INSIDE_LNG = 74.589250;
const OUTSIDE_LAT = 16.431000; // ~550m north (well outside 300m campus geofence)
const OUTSIDE_LNG = 74.589250;

function createMockRes() {
  let statusCode = 200;
  let responseData = null;
  return {
    status(code) {
      statusCode = code;
      return {
        json(data) {
          responseData = data;
        }
      };
    },
    json(data) {
      responseData = data;
    },
    getStatus: () => statusCode,
    getData: () => responseData
  };
}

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

  app.use('/api/attendance', attendanceRoutes);
  app.use('/api/reports', reportRoutes);
  app.use('/api/requests', requestRoutes);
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

async function attachApiProxy(page, serverUrl) {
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

    const target = `${serverUrl}${u.pathname}${u.search}`;
    const headers = { ...route.request().headers() };
    delete headers.host;

    const fetchRes = await fetch(target, {
      method: route.request().method(),
      headers,
      body: ['GET', 'HEAD'].includes(route.request().method()) ? undefined : route.request().postData()
    });
    const body = Buffer.from(await fetchRes.arrayBuffer());
    await route.fulfill({
      status: fetchRes.status,
      contentType: fetchRes.headers.get('content-type') || 'application/json',
      body
    });
  });
}

async function runTests() {
  console.log('='.repeat(80));
  console.log('CLE SOCIETY - AUTOMATIC GEOFENCE PUNCH-OUT & BACKGROUND TRACKING SUITE');
  console.log('='.repeat(80));

  const today = getKolkataDate();
  const suffix = Date.now().toString().slice(-6);
  const phones = {
    case13: `96110${suffix.slice(-5)}`,
    bgExit: `96220${suffix.slice(-5)}`,
    offlineRetry: `96330${suffix.slice(-5)}`,
    manualCheck: `96440${suffix.slice(-5)}`,
    admin: `96550${suffix.slice(-5)}`
  };

  let createdIds = [];
  let serverObj = null;
  let browser = null;

  try {
    const insertUser = db.prepare(`
      INSERT INTO users (employee_id, name, phone, role, department, status, institute_id)
      VALUES (?, ?, ?, ?, ?, 'active', ?)
    `);

    const user13Id = insertUser.run(`GEO-13-${suffix}`, 'Geofence InsideExit Staff', phones.case13, 'staff', 'Science', 1).lastInsertRowid;
    const bgUserId = insertUser.run(`GEO-BG-${suffix}`, 'Geofence Background Staff', phones.bgExit, 'staff', 'Mathematics', 1).lastInsertRowid;
    const offlineUserId = insertUser.run(`GEO-OFF-${suffix}`, 'Geofence Offline Staff', phones.offlineRetry, 'staff', 'Physics', 1).lastInsertRowid;
    const manualUserId = insertUser.run(`GEO-MAN-${suffix}`, 'Geofence Manual Staff', phones.manualCheck, 'staff', 'Chemistry', 1).lastInsertRowid;
    const adminId = insertUser.run(`GEO-ADM-${suffix}`, 'Geofence Admin Tester', phones.admin, 'admin', 'Administration', 1).lastInsertRowid;
    createdIds = [user13Id, bgUserId, offlineUserId, manualUserId, adminId];

    // Confirm migration 031 created outside_streak column cleanly
    const locCols = db.prepare('PRAGMA table_info(employee_locations)').all().map((c) => c.name);
    assert(locCols.includes('outside_streak'), 'employee_locations.outside_streak column must exist');

    // ------------------------------------------------------------------------
    // Case 1, Case 2, Case 3 & Case 5 (Backend Telemetry Streak, Jitter & Immutability)
    // ------------------------------------------------------------------------
    const user13 = { id: user13Id, role: 'staff', employeeId: `GEO-13-${suffix}`, phone: phones.case13 };

    // Case 1: Punch in & stay inside campus across multiple location updates
    const pInRes = createMockRes();
    attendanceController.punch({ user: user13, body: { lat: INSIDE_LAT, lng: INSIDE_LNG, accuracy: 10 } }, pInRes);
    assert.strictEqual(pInRes.getStatus(), 200);

    for (let i = 0; i < 4; i++) {
      const insideRes = createMockRes();
      attendanceController.updateLocation(
        { user: user13, body: { lat: INSIDE_LAT + i * 0.0001, lng: INSIDE_LNG, accuracy: 15 } },
        insideRes
      );
      assert.strictEqual(insideRes.getStatus(), 200);
      assert.strictEqual(insideRes.getData().isInsideCampus, true);
      assert.strictEqual(Boolean(insideRes.getData().autoPunchedOut), false);
    }
    let attRow13 = db.prepare('SELECT * FROM attendance WHERE user_id = ? AND date = ?').get(user13Id, today);
    assert.strictEqual(attRow13.punch_out_time, null, 'Case 1: Inside movement must NOT trigger auto-punch-out');
    console.log('[PASS] Case 1: Staff stays inside campus -> active tracking continues, zero auto punch-out');

    // Case 5 (GPS Fluctuations):
    // - 2 outside accurate readings + 1 coarse (> 80m) spike + 1 inside reading -> streak MUST reset to 0!
    const out1 = createMockRes();
    attendanceController.updateLocation({ user: user13, body: { lat: OUTSIDE_LAT, lng: OUTSIDE_LNG, accuracy: 20 } }, out1);
    assert.strictEqual(out1.getData().outsideStreak, 1);

    const outSpike = createMockRes();
    attendanceController.updateLocation({ user: user13, body: { lat: OUTSIDE_LAT + 0.002, lng: OUTSIDE_LNG, accuracy: 150 } }, outSpike);
    assert.strictEqual(outSpike.getData().outsideStreak, 1, 'Loose GPS spike (>80m) must NOT advance outside streak');

    const backIn = createMockRes();
    attendanceController.updateLocation({ user: user13, body: { lat: INSIDE_LAT, lng: INSIDE_LNG, accuracy: 15 } }, backIn);
    assert.strictEqual(backIn.getData().outsideStreak, 0, 'Returning inside after fluctuation must reset outside streak');

    attRow13 = db.prepare('SELECT * FROM attendance WHERE user_id = ? AND date = ?').get(user13Id, today);
    assert.strictEqual(attRow13.punch_out_time, null, 'Case 5: Fluctuating GPS must NOT cause false punch-out');

    // Also test direct /attendance/auto-punch-out inside geofence or loose accuracy is rejected cleanly
    const insideAutoReject = createMockRes();
    attendanceController.autoPunchOut({ user: user13, body: { lat: INSIDE_LAT, lng: INSIDE_LNG, accuracy: 10 } }, insideAutoReject);
    assert.strictEqual(insideAutoReject.getStatus(), 400);
    const coarseAutoReject = createMockRes();
    attendanceController.autoPunchOut({ user: user13, body: { lat: OUTSIDE_LAT, lng: OUTSIDE_LNG, accuracy: 120 } }, coarseAutoReject);
    assert.strictEqual(coarseAutoReject.getStatus(), 400);
    console.log('[PASS] Case 5: GPS accuracy spikes & brief boundary fluctuations never trigger false punch-out');

    // Case 2: 3 consecutive accurate outside telemetry points trigger server automatic punch-out once!
    const tOut1 = new Date(Date.now() - 2000).toISOString();
    const tOut2 = new Date(Date.now() - 1000).toISOString();
    const tOut3 = new Date().toISOString();
    const rOut1 = createMockRes();
    attendanceController.updateLocation({ user: user13, body: { lat: OUTSIDE_LAT, lng: OUTSIDE_LNG, accuracy: 12, timestamp: tOut1 } }, rOut1);
    assert.strictEqual(Boolean(rOut1.getData().autoPunchedOut), false);

    const rOut2 = createMockRes();
    attendanceController.updateLocation({ user: user13, body: { lat: OUTSIDE_LAT + 0.0002, lng: OUTSIDE_LNG, accuracy: 14, timestamp: tOut2 } }, rOut2);
    assert.strictEqual(Boolean(rOut2.getData().autoPunchedOut), false);

    const rOut3 = createMockRes();
    attendanceController.updateLocation({ user: user13, body: { lat: OUTSIDE_LAT + 0.0004, lng: OUTSIDE_LNG, accuracy: 11, timestamp: tOut3 } }, rOut3);
    assert.strictEqual(rOut3.getStatus(), 200);
    assert.strictEqual(rOut3.getData().autoPunchedOut, true, '3rd consecutive accurate outside reading must trigger auto-punch-out');

    attRow13 = db.prepare('SELECT * FROM attendance WHERE user_id = ? AND date = ?').get(user13Id, today);
    assert.ok(attRow13.punch_out_time && attRow13.punch_out_utc, 'Auto punch-out timestamp saved permanently');
    assert.ok(Math.abs(attRow13.location_lat_out - (OUTSIDE_LAT + 0.0004)) < 1e-6, 'Final outside latitude saved');

    const locState13 = db.prepare('SELECT * FROM employee_locations WHERE user_id = ?').get(user13Id);
    assert.strictEqual(locState13.is_tracking, 0, 'Tracking stops upon automatic punch-out');

    // Case 3: Duplicate / Retry auto-punch-out or moving back inside campus must NOT create another session or overwrite!
    const dupAutoRes = createMockRes();
    attendanceController.autoPunchOut({ user: user13, body: { lat: OUTSIDE_LAT + 0.0006, lng: OUTSIDE_LNG, accuracy: 10 } }, dupAutoRes);
    assert.strictEqual(dupAutoRes.getStatus(), 409, 'Duplicate auto-punch-out rejected safely with 409');

    const reenterRes = createMockRes();
    attendanceController.punch({ user: user13, body: { lat: INSIDE_LAT, lng: INSIDE_LNG, accuracy: 10 } }, reenterRes);
    assert.strictEqual(reenterRes.getStatus(), 409, 'Case 3: Moving back inside campus cannot start new session');

    const countRows13 = db.prepare('SELECT COUNT(*) AS c FROM attendance WHERE user_id = ? AND date = ?').get(user13Id, today).c;
    assert.strictEqual(countRows13, 1, 'Only 1 attendance row exists for user today');
    console.log('[PASS] Case 2 & Case 3: Confirmed exit auto-punches out once; returning inside keeps session completed (409)');

    // Manual punch-out smoke check (preserve manual punch-out behavior)
    const manualUser = { id: manualUserId, role: 'staff', employeeId: `GEO-MAN-${suffix}`, phone: phones.manualCheck };
    const mIn = createMockRes();
    attendanceController.punch({ user: manualUser, body: { lat: INSIDE_LAT, lng: INSIDE_LNG, accuracy: 10 } }, mIn);
    assert.strictEqual(mIn.getStatus(), 200);
    const mOut = createMockRes();
    attendanceController.punch({ user: manualUser, body: { lat: INSIDE_LAT, lng: INSIDE_LNG, accuracy: 10 } }, mOut);
    assert.strictEqual(mOut.getStatus(), 200);
    assert.ok(mOut.getData().message.includes('Punched Out successfully'));

    // ------------------------------------------------------------------------
    // Browser E2E Scenarios: Case 4 (Closed/Background Dashboard), Case 6 (Offline Disconnect + Retry), Case 7 (Instant Admin + Principal Sync)
    // ------------------------------------------------------------------------
    serverObj = await startTestServer();
    browser = await chromium.launch({ headless: true });

    // Punch in bgUser and offlineUser inside SQLite starting 1 hour ago
    const oneHourAgoUtc = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const oneHourAgoIst = getKolkataTimeString(new Date(oneHourAgoUtc));

    const insertAtt = db.prepare(`
      INSERT INTO attendance (user_id, date, punch_in_time, punch_in_utc, location_lat, location_lng, is_late, role, distance, status)
      VALUES (?, ?, ?, ?, ?, ?, 0, 'STAFF', 5, 'present')
    `);
    insertAtt.run(bgUserId, today, oneHourAgoIst, oneHourAgoUtc, INSIDE_LAT, INSIDE_LNG);
    insertAtt.run(offlineUserId, today, oneHourAgoIst, oneHourAgoUtc, INSIDE_LAT, INSIDE_LNG);
    db.prepare(`
      INSERT INTO employee_locations (user_id, latitude, longitude, accuracy, timestamp, is_inside_campus, is_tracking, outside_streak)
      VALUES (?, ?, ?, 10, ?, 1, 1, 0), (?, ?, ?, 10, ?, 1, 1, 0)
    `).run(bgUserId, INSIDE_LAT, INSIDE_LNG, oneHourAgoUtc, offlineUserId, INSIDE_LAT, INSIDE_LNG, oneHourAgoUtc);

    const adminToken = jwt.sign({ id: adminId, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1d' });
    const principalToken = jwt.sign({ id: 2, role: 'hoi', instituteId: 1 }, process.env.JWT_SECRET, { expiresIn: '1d' });

    // Open Admin Dashboard and Principal Dashboard side-by-side BEFORE auto-punch-out occurs (no manual reload allowed!)
    const adminCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const adminPage = await adminCtx.newPage();
    await attachApiProxy(adminPage, serverObj.url);
    await adminPage.addInitScript(({ token, user }) => {
      localStorage.setItem('token', token);
      localStorage.setItem('user', JSON.stringify(user));
    }, { token: adminToken, user: { id: adminId, name: 'Geofence Admin Tester', role: 'admin' } });
    await adminPage.goto(`${serverObj.url}/reports`, { waitUntil: 'domcontentloaded' });
    await adminPage.waitForSelector('text=Geofence Background Staff', { timeout: 10000 });

    const prinCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const prinPage = await prinCtx.newPage();
    await attachApiProxy(prinPage, serverObj.url);
    await prinPage.addInitScript(({ token, user }) => {
      localStorage.setItem('token', token);
      localStorage.setItem('user', JSON.stringify(user));
    }, { token: principalToken, user: { id: 2, name: 'Principal', role: 'hoi', instituteId: 1 } });
    await prinPage.goto(`${serverObj.url}/reports`, { waitUntil: 'domcontentloaded' });
    await prinPage.waitForSelector('text=Geofence Background Staff', { timeout: 10000 });

    // Case 4: Staff closes/navigates away from /dashboard (to /profile — AttendancePanel NOT mounted!) while LocationTracker runs in background
    const bgCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      permissions: ['geolocation'],
      geolocation: { latitude: INSIDE_LAT, longitude: INSIDE_LNG, accuracy: 10 }
    });
    const bgPage = await bgCtx.newPage();
    await attachApiProxy(bgPage, serverObj.url);
    const bgToken = jwt.sign({ id: bgUserId, role: 'staff', employeeId: `GEO-BG-${suffix}` }, process.env.JWT_SECRET, { expiresIn: '1d' });
    await bgPage.addInitScript(({ token, user }) => {
      localStorage.setItem('token', token);
      localStorage.setItem('user', JSON.stringify(user));
    }, { token: bgToken, user: { id: bgUserId, name: 'Geofence Background Staff', role: 'staff', phone: phones.bgExit, employee_id: `GEO-BG-${suffix}` } });

    await bgPage.goto(`${serverObj.url}/profile`, { waitUntil: 'domcontentloaded' });
    await bgPage.waitForSelector('text=Duty Tracking Active', { timeout: 10000 });

    // Move outside geofence in 3 steps on mobile viewport while AttendancePanel is NOT mounted!
    await bgCtx.setGeolocation({ latitude: OUTSIDE_LAT, longitude: OUTSIDE_LNG, accuracy: 12 });
    await bgPage.waitForTimeout(400);
    await bgCtx.setGeolocation({ latitude: OUTSIDE_LAT + 0.0001, longitude: OUTSIDE_LNG, accuracy: 14 });
    await bgPage.waitForTimeout(400);
    await bgCtx.setGeolocation({ latitude: OUTSIDE_LAT + 0.0002, longitude: OUTSIDE_LNG, accuracy: 10 });

    // Wait for automatic punch-out to persist in DB & keep staff user logged in!
    await bgPage.waitForFunction(() => !localStorage.getItem('cle_pending_auto_punch_out') && !!localStorage.getItem('token'), { timeout: 10000 });

    let bgDbRow = null;
    for (let i = 0; i < 20; i++) {
      bgDbRow = db.prepare('SELECT * FROM attendance WHERE user_id = ? AND date = ?').get(bgUserId, today);
      if (bgDbRow?.punch_out_time) break;
      await bgPage.waitForTimeout(250);
    }
    assert.ok(bgDbRow && bgDbRow.punch_out_time, 'Case 4: Global LocationTracker must record auto punch-out even when Dashboard is closed (/profile)');
    assert.strictEqual(await bgPage.evaluate(() => Boolean(localStorage.getItem('token'))), true, 'Staff member must stay logged in after auto punch-out');

    // Navigate back to /dashboard on bgPage -> confirm Shift Completed displays saved punch_out_time!
    await bgPage.goto(`${serverObj.url}/dashboard`, { waitUntil: 'domcontentloaded' });
    await bgPage.waitForSelector('text=Shift Completed', { timeout: 10000 });
    const bgDashText = await bgPage.textContent('body');
    assert.ok(bgDashText.includes(bgDbRow.punch_out_time), 'Staff dashboard shows exact auto punch-out time');
    await bgCtx.close();
    console.log('[PASS] Case 4: Background/minimized/non-dashboard LocationTracker triggers automatic punch-out & keeps user logged in');

    // Case 7: Admin & Principal Reports screens immediately reflect bgDbRow.punch_out_time via SSE WITHOUT manual reload!
    await adminPage.waitForFunction(
      ({ rowId, outTime }) => {
        const row = document.querySelector(`[data-testid="daily-row-${rowId}"]`);
        return row && row.innerText.includes(outTime);
      },
      { rowId: bgUserId, outTime: bgDbRow.punch_out_time },
      { timeout: 6000 }
    );
    await prinPage.waitForFunction(
      ({ rowId, outTime }) => {
        const row = document.querySelector(`[data-testid="daily-row-${rowId}"]`);
        return row && row.innerText.includes(outTime);
      },
      { rowId: bgUserId, outTime: bgDbRow.punch_out_time },
      { timeout: 6000 }
    );
    await adminCtx.close();
    await prinCtx.close();
    console.log('[PASS] Case 7: Admin & Principal dashboards immediately updated with matching punch-out time without manual refresh');

    // Case 6: Internet disconnects during exit -> offline queued with eventTimestamp -> reconnect retries cleanly without duplicates!
    const offCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      permissions: ['geolocation'],
      geolocation: { latitude: INSIDE_LAT, longitude: INSIDE_LNG, accuracy: 10 }
    });
    const offPage = await offCtx.newPage();
    await attachApiProxy(offPage, serverObj.url);
    const offToken = jwt.sign({ id: offlineUserId, role: 'staff', employeeId: `GEO-OFF-${suffix}` }, process.env.JWT_SECRET, { expiresIn: '1d' });
    await offPage.addInitScript(({ token, user }) => {
      localStorage.setItem('token', token);
      localStorage.setItem('user', JSON.stringify(user));
    }, { token: offToken, user: { id: offlineUserId, name: 'Geofence Offline Staff', role: 'staff', phone: phones.offlineRetry, employee_id: `GEO-OFF-${suffix}` } });

    await offPage.goto(`${serverObj.url}/dashboard`, { waitUntil: 'domcontentloaded' });
    await offPage.waitForSelector('text=Duty Tracking Active', { timeout: 10000 });

    // Disconnect internet during exit!
    await offCtx.setOffline(true);
    await offPage.evaluate(() => window.dispatchEvent(new Event('offline')));

    // Move outside 3 times while offline; capture exit time window
    const beforeOfflineExitMs = Date.now();
    await offCtx.setGeolocation({ latitude: OUTSIDE_LAT, longitude: OUTSIDE_LNG, accuracy: 15 });
    await offPage.waitForTimeout(300);
    await offCtx.setGeolocation({ latitude: OUTSIDE_LAT + 0.0002, longitude: OUTSIDE_LNG, accuracy: 15 });
    await offPage.waitForTimeout(300);
    await offCtx.setGeolocation({ latitude: OUTSIDE_LAT + 0.0004, longitude: OUTSIDE_LNG, accuracy: 12 });

    // Confirm pending auto punch-out was safely buffered locally during offline state
    await offPage.waitForFunction(() => !!localStorage.getItem('cle_pending_auto_punch_out'), { timeout: 8000 });
    const bufferedPending = await offPage.evaluate(() => JSON.parse(localStorage.getItem('cle_pending_auto_punch_out')));
    assert.ok(bufferedPending && bufferedPending.eventTimestamp, 'Offline exit must queue eventTimestamp locally');

    // Wait 1.5s before reconnecting so reconnect server time differs from offline exit event time
    await offPage.waitForTimeout(1500);

    // Restore internet connectivity -> automatic retry must fire cleanly and save the buffered exit event time!
    await offCtx.setOffline(false);
    await offPage.evaluate(() => window.dispatchEvent(new Event('online')));

    await offPage.waitForSelector('text=Shift Completed', { timeout: 10000 });
    const offRow = db.prepare('SELECT * FROM attendance WHERE user_id = ? AND date = ?').get(offlineUserId, today);
    assert.ok(offRow && offRow.punch_out_time && offRow.punch_out_utc, 'Offline retry must persist punch-out timestamp in SQLite');
    const savedOutMs = Date.parse(offRow.punch_out_utc);
    const bufferedMs = Date.parse(bufferedPending.eventTimestamp);
    assert(Math.abs(savedOutMs - bufferedMs) <= 2000, 'Saved punch_out_utc must match offline exit event time, not late reconnect time');
    assert.strictEqual(
      await offPage.evaluate(() => localStorage.getItem('cle_pending_auto_punch_out')),
      null,
      'Pending queue must clear once confirmed by server'
    );
    await offCtx.close();
    console.log('[PASS] Case 6: Offline disconnect buffers exit eventTimestamp and safely retries on reconnect without duplicates');

    console.log('='.repeat(80));
    console.log('ALL AUTOMATIC GEOFENCE PUNCH-OUT TESTS PASSED!');
    console.log('='.repeat(80));
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (serverObj) serverObj.server.close();
    if (createdIds.length > 0) {
      const placeholders = createdIds.map(() => '?').join(',');
      db.prepare(`DELETE FROM employee_location_history WHERE user_id IN (${placeholders})`).run(...createdIds);
      db.prepare(`DELETE FROM employee_locations WHERE user_id IN (${placeholders})`).run(...createdIds);
      db.prepare(`DELETE FROM attendance WHERE user_id IN (${placeholders})`).run(...createdIds);
      db.prepare(`DELETE FROM users WHERE id IN (${placeholders})`).run(...createdIds);
    }
  }
}

runTests().catch((err) => {
  console.error('TEST FAILURE:', err);
  process.exit(1);
});

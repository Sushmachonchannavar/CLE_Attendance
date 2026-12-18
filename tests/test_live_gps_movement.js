const assert = require('assert');
const http = require('http');
const fs = require('fs');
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
const auth = require('../backend/middleware/authMiddleware');
const roleMiddleware = require('../backend/middleware/roleMiddleware');
const authRoutes = require('../backend/routes/authRoutes');
const attendanceRoutes = require('../backend/routes/attendanceRoutes');
const reportRoutes = require('../backend/routes/reportRoutes');
const requestRoutes = require('../backend/routes/requestRoutes');
const reportController = require('../backend/controllers/reportController');
const attendanceController = require('../backend/controllers/attendanceController');
const { getKolkataDate } = require('../backend/utils/time');

function startBackendServer() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/auth', authRoutes);
  app.use('/api/attendance', attendanceRoutes);
  app.use('/api/requests', requestRoutes);
  app.use('/api/reports', reportRoutes);
  app.get('/api/staff-count', auth, roleMiddleware(['admin', 'hoi', 'principal']), reportController.getStaffCount);
  app.get('/api/staff', auth, roleMiddleware(['admin', 'hoi', 'principal']), reportController.getStaffList);
  app.post('/api/employee/location', auth, attendanceController.updateLocation);
  app.get('/api/admin/employee-locations', auth, roleMiddleware(['admin', 'hoi', 'principal']), attendanceController.getEmployeeLocations);
  app.get('/api/admin/employee-locations/:userId/history', auth, roleMiddleware(['admin', 'hoi', 'principal']), attendanceController.getEmployeeLocationHistory);

  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, apiUrl: `http://127.0.0.1:${addr.port}/api` });
    });
  });
}

function startStaticDistServer() {
  const distDir = path.resolve(__dirname, '../frontend/dist');
  const mimeTypes = {
    '.html': 'text/html',
    '.js': 'application/javascript',
    '.css': 'text/css',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.json': 'application/json'
  };

  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const reqPath = req.url.split('?')[0];
      let filePath = path.join(distDir, reqPath === '/' ? 'index.html' : reqPath);
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(distDir, 'index.html');
      }
      const ext = path.extname(filePath);
      res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function runTests() {
  console.log('='.repeat(80));
  console.log('CLE SOCIETY - LIVE GPS MOVEMENT TRACKING & HISTORY E2E VERIFICATION SUITE');
  console.log('='.repeat(80));

  const createdUserIds = [];
  let backendSrv;
  let frontendSrv;

  const todayStr = getKolkataDate(new Date());
  const pastDateStr = '2026-12-01';

  // Clean leftover fixtures if prior run aborted
  db.prepare("DELETE FROM users WHERE employee_id LIKE 'EMP-GPS-TEST-%'").run();

  try {
    const insertUser = db.prepare(`
      INSERT INTO users (name, phone, department, designation, employee_id, college, institute_id, role, status)
      VALUES (?, ?, 'CS', 'Lecturer', ?, ?, ?, 'staff', 'active')
    `);

    const staffAId = Number(insertUser.run('Alpha GPS Staff', '9113000101', 'EMP-GPS-TEST-A', "CLE Society's Degree College, Chikodi", 1).lastInsertRowid);
    const staffBId = Number(insertUser.run('Bravo GPS Staff', '9113000102', 'EMP-GPS-TEST-B', "CLE Society's Degree College, Chikodi", 1).lastInsertRowid);
    const staffSchId = Number(insertUser.run('School GPS Staff', '9113000103', 'EMP-GPS-TEST-C', "CLE Society's High School", 2).lastInsertRowid);
    createdUserIds.push(staffAId, staffBId, staffSchId);

    const adminUser = db.prepare("SELECT id, name, phone, role FROM users WHERE LOWER(role) = 'admin' LIMIT 1").get();
    const principalUser = db.prepare("SELECT id, name, phone, role FROM users WHERE LOWER(role) IN ('hoi', 'principal') LIMIT 1").get();
    assert(adminUser && principalUser, 'Admin and Principal accounts must exist');

    const staffAToken = jwt.sign({ id: staffAId, role: 'staff', employeeId: 'EMP-GPS-TEST-A', phone: '9113000101' }, process.env.JWT_SECRET, { expiresIn: '2h' });
    const staffBToken = jwt.sign({ id: staffBId, role: 'staff', employeeId: 'EMP-GPS-TEST-B', phone: '9113000102' }, process.env.JWT_SECRET, { expiresIn: '2h' });
    const adminToken = jwt.sign({ id: adminUser.id, role: 'admin', phone: adminUser.phone }, process.env.JWT_SECRET, { expiresIn: '2h' });
    const principalDegToken = jwt.sign({ id: principalUser.id, role: 'hoi', phone: principalUser.phone, instituteId: 1 }, process.env.JWT_SECRET, { expiresIn: '2h' });

    backendSrv = await startBackendServer();
    frontendSrv = await startStaticDistServer();
    const { apiUrl } = backendSrv;

    // ------------------------------------------------------------------------
    // Scenario 1: Staff A punches in -> initial location appears
    // ------------------------------------------------------------------------
    const punchInPosA = { lat: 16.426026, lng: 74.589250, accuracy: 12 };
    const pInResA = await fetch(`${apiUrl}/attendance/punch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${staffAToken}` },
      body: JSON.stringify(punchInPosA)
    });
    assert.strictEqual(pInResA.status, 200, 'Staff A punch-in must succeed');

    // Also punch in Staff B at slightly different start
    const punchInPosB = { lat: 16.425800, lng: 74.589000, accuracy: 10 };
    const pInResB = await fetch(`${apiUrl}/attendance/punch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${staffBToken}` },
      body: JSON.stringify(punchInPosB)
    });
    assert.strictEqual(pInResB.status, 200, 'Staff B punch-in must succeed');

    const initLocRes = await (await fetch(`${apiUrl}/admin/employee-locations`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).json();
    const initStaffA = initLocRes.employees.find((e) => e.userId === staffAId);
    assert(initStaffA, 'Staff A must appear in live employee-locations immediately after punch-in');
    assert.strictEqual(Number(initStaffA.latitude.toFixed(6)), 16.426026);
    assert.strictEqual(initStaffA.trail.length, 1);
    assert.strictEqual(initStaffA.trail[0].pointType, 'punch_in');
    console.log('[PASS] 1. Staff punch-in creates active tracking record and initial punch_in coordinate');

    // ------------------------------------------------------------------------
    // Scenario 2: Duplicate suppression + Continuous movements + Batch queue
    // ------------------------------------------------------------------------
    // Send identical stationary coordinate -> must NOT duplicate in employee_location_history
    const dupRes = await (await fetch(`${apiUrl}/employee/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${staffAToken}` },
      body: JSON.stringify({ lat: 16.426027, lng: 74.589251, accuracy: 10, timestamp: new Date().toISOString() })
    })).json();
    assert.strictEqual(dupRes.success, true);
    assert.strictEqual(dupRes.moved, false, 'Identical stationary coordinates must not bloat movement history');

    // Move Staff A across 3 meaningful points (~50m, ~110m, ~170m north-east inside campus, and batched offline points)
    const t1 = new Date(Date.now() - 40000).toISOString();
    const t2 = new Date(Date.now() - 20000).toISOString();
    const t3 = new Date().toISOString();

    const moveRes1 = await (await fetch(`${apiUrl}/employee/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${staffAToken}` },
      body: JSON.stringify({ lat: 16.426450, lng: 74.589550, accuracy: 15, timestamp: t1 })
    })).json();
    assert.strictEqual(moveRes1.moved, true);

    // Offline queued batch containing 2 consecutive moves
    const batchRes = await (await fetch(`${apiUrl}/employee/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${staffAToken}` },
      body: JSON.stringify({
        locations: [
          { lat: 16.426850, lng: 74.589850, accuracy: 18, timestamp: t2 },
          { lat: 16.427250, lng: 74.590150, accuracy: 14, timestamp: t3 }
        ]
      })
    })).json();
    assert.strictEqual(batchRes.processedCount, 2);
    assert.strictEqual(batchRes.savedTrailCount, 2, 'All distinct batched movement points must be stored in order');

    // Move Staff B along a different trajectory (south-west)
    await fetch(`${apiUrl}/employee/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${staffBToken}` },
      body: JSON.stringify({ lat: 16.425400, lng: 74.588700, accuracy: 12, timestamp: t2 })
    });

    const movedLocRes = await (await fetch(`${apiUrl}/admin/employee-locations`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).json();
    const movedStaffA = movedLocRes.employees.find((e) => e.userId === staffAId);
    const movedStaffB = movedLocRes.employees.find((e) => e.userId === staffBId);
    assert.strictEqual(Number(movedStaffA.latitude.toFixed(6)), 16.427250, 'Latest position must reflect movement, not punch-in');
    assert.strictEqual(movedStaffA.trail.length, 4, 'Staff A trail must preserve punch_in + 3 distinct moves');
    assert.strictEqual(movedStaffB.trail.length, 2, 'Staff B must have separate 2-point trail');
    assert(movedStaffA.movedFromPunchInMeters > 100, 'Moved distance from punch-in must reflect actual displacement');
    console.log('[PASS] 2. Stationary duplicates suppressed, continuous + batched movements preserved in backend history');

    // Also seed historical route for Staff A (Institute 1) and Staff C (Institute 2) on pastDateStr
    const pastAttA = db.prepare(`
      INSERT INTO attendance (user_id, date, punch_in_time, punch_out_time, punch_in_utc, punch_out_utc, location_lat, location_lng, location_lat_out, location_lng_out, status, total_working_hours)
      VALUES (?, ?, '09:00:00 AM', '05:00:00 PM', '2026-12-01T03:30:00.000Z', '2026-12-01T11:30:00.000Z', 16.426000, 74.589200, 16.427000, 74.590000, 'present', '08:00')
    `).run(staffAId, pastDateStr).lastInsertRowid;

    const insertHist = db.prepare(`
      INSERT INTO employee_location_history (user_id, attendance_id, date, latitude, longitude, accuracy, is_inside_campus, point_type, recorded_at)
      VALUES (?, ?, ?, ?, ?, 15, 1, ?, ?)
    `);
    insertHist.run(staffAId, pastAttA, pastDateStr, 16.426000, 74.589200, 'punch_in', '2026-12-01T03:30:00.000Z');
    insertHist.run(staffAId, pastAttA, pastDateStr, 16.426500, 74.589600, 'movement', '2026-12-01T06:00:00.000Z');
    insertHist.run(staffAId, pastAttA, pastDateStr, 16.427000, 74.590000, 'punch_out', '2026-12-01T11:30:00.000Z');

    const pastAttC = db.prepare(`
      INSERT INTO attendance (user_id, date, punch_in_time, punch_out_time, punch_in_utc, punch_out_utc, location_lat, location_lng, location_lat_out, location_lng_out, status, total_working_hours)
      VALUES (?, ?, '09:10:00 AM', '04:10:00 PM', '2026-12-01T03:40:00.000Z', '2026-12-01T10:40:00.000Z', 16.426100, 74.589100, 16.426600, 74.589400, 'present', '07:00')
    `).run(staffSchId, pastDateStr).lastInsertRowid;
    insertHist.run(staffSchId, pastAttC, pastDateStr, 16.426100, 74.589100, 'punch_in', '2026-12-01T03:40:00.000Z');
    insertHist.run(staffSchId, pastAttC, pastDateStr, 16.426600, 74.589400, 'punch_out', '2026-12-01T10:40:00.000Z');

    // Verify Principal (Degree College) cannot access High School Staff C's history!
    const crossHistRes = await fetch(`${apiUrl}/admin/employee-locations/${staffSchId}/history?date=${pastDateStr}`, {
      headers: { Authorization: `Bearer ${principalDegToken}` }
    });
    assert.strictEqual(crossHistRes.status, 403, 'Principal must not view another institute staff GPS history');

    // ------------------------------------------------------------------------
    // Scenarios 3, 4, 5, 7 (Playwright Browser): Map Markers, Polylines, Staff Selection, Live Staff Watch, & Historical Date
    // ------------------------------------------------------------------------
    const browser = await chromium.launch({ headless: true });
    try {
      // 3a. Verify Staff Browser LocationTracker automatically captures watchPosition movement & sends to backend!
      const staffCtx = await browser.newContext({
        viewport: { width: 412, height: 860 },
        permissions: ['geolocation'],
        geolocation: { latitude: 16.426026, longitude: 74.589250, accuracy: 12 }
      });
      const staffPage = await staffCtx.newPage();
      await staffPage.route('**/api/**', async (route) => {
        const u = new URL(route.request().url());
        const target = `${apiUrl}${u.pathname.replace(/^\/api/, '')}${u.search}`;
        const headers = { ...route.request().headers() };
        delete headers.host;
        const fetchRes = await fetch(target, {
          method: route.request().method(),
          headers,
          body: ['GET', 'HEAD'].includes(route.request().method()) ? undefined : route.request().postData()
        });
        const body = Buffer.from(await fetchRes.arrayBuffer());
        await route.fulfill({ status: fetchRes.status, contentType: fetchRes.headers.get('content-type') || 'application/json', body });
      });
      await staffPage.addInitScript(({ token, staffBId }) => {
        localStorage.setItem('token', token);
        localStorage.setItem('user', JSON.stringify({ id: staffBId, name: 'Bravo GPS Staff', role: 'staff', employee_id: 'EMP-GPS-TEST-B' }));
      }, { token: staffBToken, staffBId });

      await staffPage.goto(`${frontendSrv.url}/dashboard`, { waitUntil: 'networkidle' });
      await staffPage.waitForSelector('text=Duty Tracking Active', { timeout: 6000 });

      // Simulate Staff B physically moving > 150m north inside campus
      await staffCtx.setGeolocation({ latitude: 16.426950, longitude: 74.588900, accuracy: 15 });
      await staffPage.waitForTimeout(1200);

      const liveCheckB = await (await fetch(`${apiUrl}/admin/employee-locations`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      })).json();
      const updatedStaffB = liveCheckB.employees.find((e) => e.userId === staffBId);
      assert(
        updatedStaffB.trail.some((pt) => Math.abs(pt.lat - 16.426950) < 0.0001),
        'LocationTracker watchPosition must send live staff movement coordinates automatically to backend'
      );
      await staffCtx.close();
      console.log('[PASS] 3a. Browser LocationTracker watchPosition automatically captures and sends staff movement to server');

      // 3b, 4, 5, 7: Admin Live GPS Map & Historical Playback verification
      const adminCtx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
      const adminPage = await adminCtx.newPage();
      await adminPage.route('**/api/**', async (route) => {
        const u = new URL(route.request().url());
        if (u.pathname.endsWith('/attendance/stream')) {
          return route.abort();
        }
        const target = `${apiUrl}${u.pathname.replace(/^\/api/, '')}${u.search}`;
        const headers = { ...route.request().headers() };
        delete headers.host;
        const fetchRes = await fetch(target, {
          method: route.request().method(),
          headers,
          body: ['GET', 'HEAD'].includes(route.request().method()) ? undefined : route.request().postData()
        });
        const body = Buffer.from(await fetchRes.arrayBuffer());
        await route.fulfill({ status: fetchRes.status, contentType: fetchRes.headers.get('content-type') || 'application/json', body });
      });
      await adminPage.addInitScript(({ token, adminUser }) => {
        localStorage.setItem('token', token);
        localStorage.setItem('user', JSON.stringify(adminUser));
      }, { token: adminToken, adminUser });

      await adminPage.goto(`${frontendSrv.url}/admin/tracking`, { waitUntil: 'domcontentloaded' });
      await adminPage.waitForSelector('text=Alpha GPS Staff', { timeout: 6000 });
      await adminPage.waitForSelector('text=Bravo GPS Staff', { timeout: 6000 });
      // Verify latest coordinates rendered in sidebar list (not just punch-in!)
      const sidebarText = await adminPage.textContent('body');
      assert(sidebarText.includes('16.4273, 74.5902') || sidebarText.includes('16.42725') || sidebarText.includes('4 pts'), 'Admin UI must reflect latest coordinates and point count');

      // Wait briefly for Leaflet SVG overlay paths (1 campus polygon + >= 2 active staff movement polylines)
      await adminPage.waitForTimeout(600);
      const overviewPaths = await adminPage.$$eval('.leaflet-overlay-pane svg path', (paths) =>
        paths.map((p) => ({ stroke: p.getAttribute('stroke'), fill: p.getAttribute('fill'), d: p.getAttribute('d') }))
      );
      const nonGeofencePolylines = overviewPaths.filter((p) => p.fill === 'none');
      assert(nonGeofencePolylines.length >= 2, `Overview map must draw separate movement polylines for multiple active staff, found ${nonGeofencePolylines.length}`);
      assert.notStrictEqual(nonGeofencePolylines[0].stroke, nonGeofencePolylines[1].stroke, 'Different staff members must have distinguishable trail colors');
      console.log('[PASS] 3b & 4. Admin map shows latest markers and separate movement trail polylines for all active staff');

      // Scenario 5: Admin clicks Alpha GPS Staff -> ONLY Alpha's route appears!
      await adminPage.click('button:has-text("Alpha GPS Staff")');
      await adminPage.waitForSelector('[data-testid="selected-staff-movement-history"]', { timeout: 5000 });
      const selectedHistoryText = await adminPage.locator('[data-testid="selected-staff-movement-history"]').innerText();
      assert(selectedHistoryText.includes('Alpha GPS Staff'));
      assert(selectedHistoryText.includes('16.42603') && selectedHistoryText.includes('16.42725'));

      await adminPage.waitForTimeout(400);
      const isolatedPolylines = await adminPage.$$eval('.leaflet-overlay-pane svg path', (paths) =>
        paths.filter((p) => p.getAttribute('fill') === 'none').length
      );
      assert.strictEqual(isolatedPolylines, 1, 'Selecting a staff member must display ONLY that staff member route polyline');
      console.log('[PASS] 5. Selecting Alpha GPS Staff isolates map trail & shows movement history timeline');

      // ----------------------------------------------------------------------
      // Scenario 6: Staff punches out -> tracking stops + final coordinate saved
      // ----------------------------------------------------------------------
      const pOutResA = await fetch(`${apiUrl}/attendance/punch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${staffAToken}` },
        body: JSON.stringify({ lat: 16.427310, lng: 74.590210, accuracy: 11 })
      });
      assert.strictEqual(pOutResA.status, 200, 'Staff A punch-out must succeed');

      // Further location updates after punch-out must be rejected!
      const afterOutPost = await fetch(`${apiUrl}/employee/location`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${staffAToken}` },
        body: JSON.stringify({ lat: 16.428000, lng: 74.591000, accuracy: 10 })
      });
      assert.strictEqual(afterOutPost.status, 400, 'Updates after punch-out must be rejected');

      // Verify punch_out point saved as final trail point and tracking stopped
      const postOutCheck = await (await fetch(`${apiUrl}/admin/employee-locations`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      })).json();
      assert(!postOutCheck.employees.some((e) => e.userId === staffAId), 'Punched-out staff must leave active On Duty list');
      const completedA = postOutCheck.completedEmployees.find((e) => e.userId === staffAId);
      assert(completedA && completedA.trail[completedA.trail.length - 1].pointType === 'punch_out', 'Completed route must end with punch_out point');
      console.log('[PASS] 6. Punch-out stops tracking, saves final punch_out coordinate, and moves route to Completed');

      // Scenario 7: Admin selects previous date -> saved movement history visible
      await adminPage.fill('[data-testid="tracking-date-picker"]', pastDateStr);
      await adminPage.waitForSelector('text=Historical Route Playback', { timeout: 6000 });
      await adminPage.waitForSelector('text=School GPS Staff', { timeout: 5000 });
      await adminPage.click('button:has-text("Alpha GPS Staff")');
      await adminPage.waitForSelector('[data-testid="selected-staff-movement-history"]', { timeout: 5000 });
      const pastHistText = await adminPage.locator('[data-testid="selected-staff-movement-history"]').textContent();
      assert(/punch in/i.test(pastHistText) && /punch out/i.test(pastHistText) && pastHistText.includes('16.42650'), 'Historical playback must show saved punch-in to punch-out route');
      console.log('[PASS] 7. Previous date selection loads saved punch-in to punch-out movement history on Admin map');

      await adminCtx.close();
    } finally {
      await browser.close();
    }

    console.log('='.repeat(80));
    console.log('ALL LIVE GPS MOVEMENT TRACKING & HISTORY VERIFICATION TESTS PASSED!');
    console.log('='.repeat(80));
  } finally {
    for (const uid of createdUserIds) {
      try {
        db.prepare('DELETE FROM employee_location_history WHERE user_id = ?').run(uid);
        db.prepare('DELETE FROM employee_locations WHERE user_id = ?').run(uid);
        db.prepare('DELETE FROM attendance WHERE user_id = ?').run(uid);
        db.prepare('DELETE FROM users WHERE id = ?').run(uid);
      } catch {}
    }
    if (backendSrv) await new Promise((r) => backendSrv.server.close(r));
    if (frontendSrv) await new Promise((r) => frontendSrv.server.close(r));
  }
}

runTests().catch((err) => {
  console.error('[TEST FAILED]', err);
  process.exit(1);
});

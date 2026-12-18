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
process.env.PRINCIPAL_PHONE = process.env.PRINCIPAL_PHONE || '7411666177';
process.env.ADMIN_PHONE = process.env.ADMIN_PHONE || '9448378417';
process.env.DEMO_LOGIN_ENABLED = 'true';
process.env.DEMO_ADMIN_PHONE = '9999999999';
process.env.DEMO_OTP = '123456';

// Stub XSMS outbound HTTP dispatch so test runs deterministically without external SMS credits
const axiosPath = require.resolve('axios', {
  paths: [path.resolve(__dirname, '../backend/utils')]
});
const axiosMod = require(axiosPath);
const axiosClient = axiosMod.default && axiosMod.default.defaults ? axiosMod.default : axiosMod;
const originalAdapter = axiosClient.defaults.adapter;
const capturedOtpByPhone = {};

axiosClient.defaults.adapter = async (config) => {
  const mobiles = String(config?.params?.mobiles || '');
  const msg = String(config?.params?.message || '');
  const match = msg.match(/\b(\d{6})\b/);
  if (mobiles && match) {
    capturedOtpByPhone[mobiles] = match[1];
  }
  return {
    data: '1234567890',
    status: 200,
    statusText: 'OK',
    headers: {},
    config
  };
};

const express = require('../backend/node_modules/express');
const cookieParser = require('../backend/node_modules/cookie-parser');
const { chromium } = require('@playwright/test');

const db = require('../backend/database');
const auth = require('../backend/middleware/authMiddleware');
const roleMiddleware = require('../backend/middleware/roleMiddleware');
const authRoutes = require('../backend/routes/authRoutes');
const reportRoutes = require('../backend/routes/reportRoutes');
const requestRoutes = require('../backend/routes/requestRoutes');
const attendanceRoutes = require('../backend/routes/attendanceRoutes');
const reportController = require('../backend/controllers/reportController');
const attendanceController = require('../backend/controllers/attendanceController');
const { getKolkataDate } = require('../backend/utils/time');

const PRINCIPAL_PHONE = '7411666177';
const DEMO_ADMIN_PHONE = '9999999999';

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
  app.get('/api/admin/employee-locations', auth, roleMiddleware(['admin', 'hoi', 'principal']), attendanceController.getEmployeeLocations);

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

function clearOtpAndLockouts(phones) {
  for (const p of phones) {
    db.prepare('DELETE FROM otps WHERE phone = ? OR phone = ?').run(p, `+91${p}`);
    db.prepare('DELETE FROM auth_lockouts WHERE identifier LIKE ?').run(`%${p}%`);
  }
}

async function runTests() {
  console.log('='.repeat(80));
  console.log('CLE SOCIETY - PRINCIPAL INSTITUTE SELECTION & MULTI-INSTITUTE ISOLATION SUITE');
  console.log('='.repeat(80));

  const createdUserIds = [];
  const createdSessionIds = [];
  let backendSrv;
  let frontendSrv;

  const todayStr = getKolkataDate(new Date());
  const nowUtc = new Date().toISOString();
  const futureDate = '2027-06-15';

  // Clean previous interrupted test data if any
  db.prepare("DELETE FROM users WHERE employee_id LIKE 'EMP-INST-TEST-%'").run();

  try {
    // 1. Verify institutes table schema & 3 canonical institutes
    const institutes = db.prepare('SELECT id, code, name FROM institutes ORDER BY id ASC').all();
    assert.strictEqual(institutes.length, 3);
    assert.strictEqual(institutes[0].name, "CLE Society's Degree College, Chikodi");
    assert.strictEqual(institutes[1].name, "CLE Society's High School");
    assert.strictEqual(institutes[2].name, "CLE Society's PU College");
    console.log('[PASS] 1. Institutes table seeded with exact 3 CLE Society institutes');

    // Seed 3 isolated staff users, one in each institute, with attendance, leaves, ODs, and live GPS tracking
    const insertUser = db.prepare(`
      INSERT INTO users (name, phone, department, designation, employee_id, college, institute_id, role, status)
      VALUES (?, ?, ?, 'Lecturer', ?, ?, ?, 'staff', 'active')
    `);

    const degStaffId = Number(insertUser.run('Degree Inst Staff', '9112000101', 'B.Sc.', 'EMP-INST-TEST-1', "CLE Society's Degree College, Chikodi", 1).lastInsertRowid);
    const schStaffId = Number(insertUser.run('School Inst Staff', '9112000102', 'Science', 'EMP-INST-TEST-2', "CLE Society's High School", 2).lastInsertRowid);
    const puStaffId = Number(insertUser.run('PU Inst Staff', '9112000103', 'PCM', 'EMP-INST-TEST-3', "CLE Society's PU College", 3).lastInsertRowid);
    createdUserIds.push(degStaffId, schStaffId, puStaffId);

    // Seed attendance for today across all 3
    for (const uid of createdUserIds) {
      db.prepare(`
        INSERT INTO attendance (user_id, date, punch_in_time, punch_in_utc, location_lat, location_lng, is_late, role, distance, status)
        VALUES (?, ?, '09:05:00 AM', ?, 16.426026, 74.589250, 0, 'STAFF', 5, 'present')
      `).run(uid, todayStr, nowUtc);
      db.prepare(`
        INSERT OR REPLACE INTO employee_locations (user_id, latitude, longitude, accuracy, timestamp, is_inside_campus, is_tracking)
        VALUES (?, 16.426026, 74.589250, 5, ?, 1, 1)
      `).run(uid, nowUtc);
    }

    // Seed 1 pending leave & 1 pending OD per staff user
    const insertLeave = db.prepare(`
      INSERT INTO leaves (user_id, type, start_date, end_date, reason, status, role)
      VALUES (?, 'Casual Leave', ?, ?, ?, 'pending', 'STAFF')
    `);
    const degLeaveId = Number(insertLeave.run(degStaffId, futureDate, futureDate, 'Degree college family event').lastInsertRowid);
    const schLeaveId = Number(insertLeave.run(schStaffId, futureDate, futureDate, 'High school medical leave').lastInsertRowid);
    const puLeaveId = Number(insertLeave.run(puStaffId, futureDate, futureDate, 'PU college seminar').lastInsertRowid);

    const insertOD = db.prepare(`
      INSERT INTO od_requests (user_id, purpose, place, date, status, role)
      VALUES (?, ?, 'Chikodi Exam Center', ?, 'pending', 'STAFF')
    `);
    const degOdId = Number(insertOD.run(degStaffId, 'Degree Practical Exam Duty', futureDate).lastInsertRowid);
    const schOdId = Number(insertOD.run(schStaffId, 'School Inspection Duty', futureDate).lastInsertRowid);
    const puOdId = Number(insertOD.run(puStaffId, 'PU Board Evaluation Duty', futureDate).lastInsertRowid);

    clearOtpAndLockouts([PRINCIPAL_PHONE, DEMO_ADMIN_PHONE]);

    backendSrv = await startBackendServer();
    const { apiUrl } = backendSrv;

    // 2. Principal OTP Login -> must return requiresInstituteSelection: true and NO institute selected yet
    const loginRes = await fetch(`${apiUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: PRINCIPAL_PHONE, role: 'hoi' })
    });
    assert.strictEqual(loginRes.status, 200);
    const otp = capturedOtpByPhone[PRINCIPAL_PHONE];
    assert(otp && /^\d{6}$/.test(otp));

    const verifyRes = await fetch(`${apiUrl}/auth/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: PRINCIPAL_PHONE, otp, role: 'hoi' })
    });
    assert.strictEqual(verifyRes.status, 200);
    const verifyData = await verifyRes.json();
    assert.strictEqual(verifyData.requiresInstituteSelection, true);
    assert.strictEqual(verifyData.selectedInstitute, null);
    assert.strictEqual(verifyData.user.instituteId, null);

    let principalToken = verifyData.token;
    const principalHeaders = () => ({
      'Content-Type': 'application/json',
      Authorization: `Bearer ${principalToken}`
    });

    const pSessionRow = db.prepare('SELECT id, selected_institute_id FROM user_sessions WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(verifyData.user.id);
    if (pSessionRow) {
      createdSessionIds.push(pSessionRow.id);
      assert.strictEqual(pSessionRow.selected_institute_id, null, 'Initial Principal session must have NULL selected_institute_id');
    }
    console.log('[PASS] 2. Principal OTP verification requires post-OTP institute selection');

    // 3. Before institute selection: ALL Principal endpoints must reject with 403 INSTITUTE_SELECTION_REQUIRED
    for (const ep of [
      '/staff',
      '/staff-count',
      `/reports/daily?date=${todayStr}`,
      '/reports/monthly/summary?month=6&year=2027',
      '/reports/monthly/leave-od?month=6&year=2027',
      '/requests/leaves/all',
      '/requests/od/all',
      '/admin/employee-locations'
    ]) {
      const r = await fetch(`${apiUrl}${ep}`, { headers: principalHeaders() });
      assert.strictEqual(r.status, 403, `Expected 403 before institute selection on ${ep}, got ${r.status}`);
      const j = await r.json();
      assert.strictEqual(j.code, 'INSTITUTE_SELECTION_REQUIRED');
    }
    console.log('[PASS] 3. Unselected Principal session blocked (403) across all institute endpoints');

    // 4. Demo Admin login (9999999999) + retain full cross-institute visibility
    const dLogin = await fetch(`${apiUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: DEMO_ADMIN_PHONE, role: 'admin' })
    });
    assert.strictEqual(dLogin.status, 200);
    const dVerify = await fetch(`${apiUrl}/auth/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: DEMO_ADMIN_PHONE, otp: '123456', role: 'admin' })
    });
    assert.strictEqual(dVerify.status, 200);
    const adminData = await dVerify.json();
    assert.strictEqual(adminData.requiresInstituteSelection, false);
    const adminToken = adminData.token;
    const aSess = db.prepare('SELECT id FROM user_sessions WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(adminData.user.id);
    if (aSess) createdSessionIds.push(aSess.id);

    // Verify non-Principal (Admin) cannot call select-institute
    const adminSelectTry = await fetch(`${apiUrl}/auth/select-institute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ instituteId: 1 })
    });
    assert.strictEqual(adminSelectTry.status, 403, 'Admin cannot impersonate Principal institute-select endpoint');

    // Invalid instituteId rejected with 400
    const badInstTry = await fetch(`${apiUrl}/auth/select-institute`, {
      method: 'POST',
      headers: principalHeaders(),
      body: JSON.stringify({ instituteId: 999 })
    });
    assert.strictEqual(badInstTry.status, 400);
    console.log('[PASS] 4. Admin skips institute selection, non-Principal select rejected, invalid instituteId rejected');

    // 5. Select Degree College (id=1) -> verify strict single-institute isolation across EVERY module!
    const selDegRes = await fetch(`${apiUrl}/auth/select-institute`, {
      method: 'POST',
      headers: principalHeaders(),
      body: JSON.stringify({ instituteId: 1 })
    });
    assert.strictEqual(selDegRes.status, 200);
    const selDegData = await selDegRes.json();
    assert.strictEqual(selDegData.instituteId, 1);
    assert.strictEqual(selDegData.selectedInstitute.name, "CLE Society's Degree College, Chikodi");
    principalToken = selDegData.token;

    const sessAfterDeg = db.prepare('SELECT selected_institute_id FROM user_sessions WHERE id = ?').get(pSessionRow.id);
    assert.strictEqual(sessAfterDeg.selected_institute_id, 1, 'selected_institute_id must be persisted in SQLite session');

    // Even if client passes ?instituteId=2 or query param override, backend enforces session institute 1!
    const degStaffList = await (await fetch(`${apiUrl}/staff?instituteId=2`, { headers: principalHeaders() })).json();
    const degStaffIds = degStaffList.staff.map((u) => u.id);
    assert(degStaffIds.includes(degStaffId), 'Degree staff must appear when Degree College selected');
    assert(!degStaffIds.includes(schStaffId), 'High School staff must NEVER appear when Degree College selected');
    assert(!degStaffIds.includes(puStaffId), 'PU College staff must NEVER appear when Degree College selected');

    const degDaily = await (await fetch(`${apiUrl}/reports/daily?date=${todayStr}`, { headers: principalHeaders() })).json();
    const degDailyIds = degDaily.report.map((r) => r.id);
    assert(degDailyIds.includes(degStaffId) && !degDailyIds.includes(schStaffId) && !degDailyIds.includes(puStaffId));
    assert.strictEqual(degDaily.institute.id, 1);

    const degMonthly = await (await fetch(`${apiUrl}/reports/monthly/summary?month=6&year=2027`, { headers: principalHeaders() })).json();
    const degMonthlyIds = degMonthly.staffSummary.map((r) => r.id);
    assert(degMonthlyIds.includes(degStaffId) && !degMonthlyIds.includes(schStaffId) && !degMonthlyIds.includes(puStaffId));

    const degReg = await (await fetch(`${apiUrl}/reports/monthly/leave-od?month=6&year=2027`, { headers: principalHeaders() })).json();
    const degRegLeaveIds = degReg.pending.filter((i) => i.category === 'leave').map((i) => i.id);
    const degRegOdIds = degReg.pending.filter((i) => i.category === 'od').map((i) => i.id);
    assert(degRegLeaveIds.includes(degLeaveId) && !degRegLeaveIds.includes(schLeaveId) && !degRegLeaveIds.includes(puLeaveId));
    assert(degRegOdIds.includes(degOdId) && !degRegOdIds.includes(schOdId) && !degRegOdIds.includes(puOdId));

    const degLeaves = await (await fetch(`${apiUrl}/requests/leaves/all`, { headers: principalHeaders() })).json();
    assert(degLeaves.some((l) => l.id === degLeaveId));
    assert(!degLeaves.some((l) => l.id === schLeaveId || l.id === puLeaveId));

    const degOds = await (await fetch(`${apiUrl}/requests/od/all`, { headers: principalHeaders() })).json();
    assert(degOds.some((o) => o.id === degOdId));
    assert(!degOds.some((o) => o.id === schOdId || o.id === puOdId));

    const degLocs = await (await fetch(`${apiUrl}/admin/employee-locations`, { headers: principalHeaders() })).json();
    const degLocIds = degLocs.employees.map((e) => e.userId);
    assert(degLocIds.includes(degStaffId) && !degLocIds.includes(schStaffId) && !degLocIds.includes(puStaffId));

    // Cross-institute approval/rejection must be rejected with 403!
    const crossLeaveApprove = await fetch(`${apiUrl}/requests/leaves/${schLeaveId}`, {
      method: 'PUT',
      headers: principalHeaders(),
      body: JSON.stringify({ status: 'approved' })
    });
    assert.strictEqual(crossLeaveApprove.status, 403, 'Cross-institute leave approval must be rejected with 403');

    const crossOdApprove = await fetch(`${apiUrl}/requests/od/${puOdId}`, {
      method: 'PUT',
      headers: principalHeaders(),
      body: JSON.stringify({ status: 'approved' })
    });
    assert.strictEqual(crossOdApprove.status, 403, 'Cross-institute OD approval must be rejected with 403');
    console.log('[PASS] 5. Degree College selection enforces strict isolation across all 7 Principal modules & blocks cross-institute actions');

    // 6. Switch Institute -> High School (2), then PU College (3), plus verify Admin sees ALL 3!
    const selSchRes = await fetch(`${apiUrl}/auth/select-institute`, {
      method: 'POST',
      headers: principalHeaders(),
      body: JSON.stringify({ instituteId: 2 })
    });
    assert.strictEqual(selSchRes.status, 200);
    const selSchData = await selSchRes.json();
    principalToken = selSchData.token;
    assert.strictEqual(db.prepare('SELECT selected_institute_id FROM user_sessions WHERE id = ?').get(pSessionRow.id).selected_institute_id, 2);

    const schDaily = await (await fetch(`${apiUrl}/reports/daily?date=${todayStr}`, { headers: principalHeaders() })).json();
    const schDailyIds = schDaily.report.map((r) => r.id);
    assert(!schDailyIds.includes(degStaffId) && schDailyIds.includes(schStaffId) && !schDailyIds.includes(puStaffId));

    // Verify old Degree College JWT cannot override DB session (even if someone replays old token, session has institute 2!)
    const replayDegRes = await (await fetch(`${apiUrl}/staff`, {
      headers: { Authorization: `Bearer ${selDegData.token}` }
    })).json();
    const replayIds = replayDegRes.staff.map((u) => u.id);
    assert(replayIds.includes(schStaffId) && !replayIds.includes(degStaffId), 'DB session selected_institute_id must override stale JWT claim');

    // Switch to PU College (3)
    const selPuRes = await fetch(`${apiUrl}/auth/select-institute`, {
      method: 'POST',
      headers: principalHeaders(),
      body: JSON.stringify({ instituteId: 3 })
    });
    const selPuData = await selPuRes.json();
    principalToken = selPuData.token;
    const puDaily = await (await fetch(`${apiUrl}/reports/daily?date=${todayStr}`, { headers: principalHeaders() })).json();
    const puDailyIds = puDaily.report.map((r) => r.id);
    assert(!puDailyIds.includes(degStaffId) && !puDailyIds.includes(schStaffId) && puDailyIds.includes(puStaffId));

    // Society Admin sees ALL 3 institutes' staff!
    const adminDaily = await (await fetch(`${apiUrl}/reports/daily?date=${todayStr}`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).json();
    const adminIds = adminDaily.report.map((r) => r.id);
    assert(adminIds.includes(degStaffId) && adminIds.includes(schStaffId) && adminIds.includes(puStaffId), 'Society Admin must retain access to all institutes');
    console.log('[PASS] 6. Institute switching (High School / PU College), stale-JWT protection, and Admin multi-institute access verified');

    // 7. Full Playwright Browser E2E Verification
    frontendSrv = await startStaticDistServer();
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
      const page = await context.newPage();

      // Forward /api/** directly to real local Express backendSrv!
      await page.route('**/api/**', async (route) => {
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
        await route.fulfill({
          status: fetchRes.status,
          contentType: fetchRes.headers.get('content-type') || 'application/json',
          body
        });
      });

      clearOtpAndLockouts([PRINCIPAL_PHONE]);
      await page.goto(`${frontendSrv.url}/login`, { waitUntil: 'networkidle' });
      await page.selectOption('select', 'hoi');
      await page.fill('input[type="tel"]', PRINCIPAL_PHONE);
      await page.click('button[type="submit"]');
      await page.waitForSelector('text=Verify OTP', { timeout: 5000 });

      const uiOtp = capturedOtpByPhone[PRINCIPAL_PHONE];
      assert(uiOtp, 'Principal OTP dispatched cleanly');
      await page.locator('#otp-verification-input').fill(uiOtp);
      await page.click('button:has-text("Verify & Continue")');

      // Must land on "Select Your Institute" screen!
      await page.waitForSelector('text=Select Your Institute', { timeout: 8000 });
      const selectScreenText = await page.textContent('body');
      assert(selectScreenText.includes("CLE Society's Degree College, Chikodi"));
      assert(selectScreenText.includes("CLE Society's High School"));
      assert(selectScreenText.includes("CLE Society's PU College"));

      // Selecting Degree College opens Principal Dashboard filtered ONLY to Degree College
      await page.click('[data-testid="institute-card-1"]');
      await page.waitForSelector('text=Principal Portal', { timeout: 8000 });
      await page.waitForSelector('[data-testid="principal-active-institute-badge"]', { timeout: 5000 });
      const dashTextDeg = await page.textContent('body');
      assert(dashTextDeg.includes("CLE Society's Degree College, Chikodi"));
      assert(dashTextDeg.includes('Degree Inst Staff'));
      assert(!dashTextDeg.includes('School Inst Staff'), 'Dashboard must NOT show High School staff when Degree College selected');
      assert(!dashTextDeg.includes('PU Inst Staff'), 'Dashboard must NOT show PU College staff when Degree College selected');

      // Navigate to Reports -> Daily Roll-Call -> verify only Degree Staff visible
      await page.goto(`${frontendSrv.url}/reports`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="daily-attendance-table"]', { timeout: 5000 });
      const repDegText = await page.textContent('body');
      assert(repDegText.includes('Degree Inst Staff') && !repDegText.includes('School Inst Staff') && !repDegText.includes('PU Inst Staff'));

      // Navigate to Leave Requests -> verify only Degree Leave visible
      await page.goto(`${frontendSrv.url}/leave-requests`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('text=Degree college family event', { timeout: 5000 });
      const leaveDegText = await page.textContent('body');
      assert(!leaveDegText.includes('High school medical leave') && !leaveDegText.includes('PU college seminar'));

      // Click "Change Institute" -> select High School -> verify Dashboard updates cleanly!
      await page.goto(`${frontendSrv.url}/dashboard`, { waitUntil: 'domcontentloaded' });
      await page.click('[data-testid="change-institute-btn"]');
      await page.waitForSelector('text=Select Your Institute', { timeout: 5000 });
      await page.click('[data-testid="institute-card-2"]');
      await page.waitForSelector('text=Principal Portal', { timeout: 8000 });
      await page.waitForSelector('text=School Inst Staff', { timeout: 5000 });
      const dashTextSch = await page.textContent('body');
      assert(dashTextSch.includes("CLE Society's High School"));
      assert(!dashTextSch.includes('Degree Inst Staff'));
      assert(!dashTextSch.includes('PU Inst Staff'));

      // Record browser session for cleanup
      const uiSess = db.prepare('SELECT id FROM user_sessions WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(verifyData.user.id);
      if (uiSess) createdSessionIds.push(uiSess.id);

      console.log('[PASS] 7. Full Playwright UI flow verified: OTP -> Select Your Institute -> Module Isolation -> Change Institute');
    } finally {
      await browser.close();
    }

    console.log('='.repeat(80));
    console.log('ALL PRINCIPAL INSTITUTE SELECTION & ISOLATION TESTS PASSED SUCCESSFULLY!');
    console.log('='.repeat(80));
  } finally {
    axiosClient.defaults.adapter = originalAdapter;
    clearOtpAndLockouts([PRINCIPAL_PHONE, DEMO_ADMIN_PHONE]);
    for (const sid of createdSessionIds) {
      try { db.prepare('DELETE FROM user_sessions WHERE id = ?').run(sid); } catch {}
    }
    for (const uid of createdUserIds) {
      try {
        db.prepare('DELETE FROM employee_locations WHERE user_id = ?').run(uid);
        db.prepare('DELETE FROM leaves WHERE user_id = ?').run(uid);
        db.prepare('DELETE FROM od_requests WHERE user_id = ?').run(uid);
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

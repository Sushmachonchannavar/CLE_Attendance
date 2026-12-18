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
const authRoutes = require('../backend/routes/authRoutes');
const reportRoutes = require('../backend/routes/reportRoutes');
const requestRoutes = require('../backend/routes/requestRoutes');
const attendanceRoutes = require('../backend/routes/attendanceRoutes');
const authController = require('../backend/controllers/authController');
const reportController = require('../backend/controllers/reportController');
const auth = require('../backend/middleware/authMiddleware');
const roleMiddleware = require('../backend/middleware/roleMiddleware');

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
    cookie() {
      return this;
    },
    getStatus: () => statusCode,
    getData: () => responseData
  };
}

function startTestServer() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/auth', authRoutes);
  app.use('/api/attendance', attendanceRoutes);
  app.use('/api/reports', reportRoutes);
  app.use('/api/requests', requestRoutes);
  app.get('/api/staff-count', auth, roleMiddleware(['admin', 'hoi', 'principal']), reportController.getStaffCount);
  app.get('/api/staff', auth, roleMiddleware(['admin', 'hoi', 'principal']), reportController.getStaffList);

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
  console.log('CLE SOCIETY - EMPLOYMENT TYPE REGISTRATION, PROFILE & ADMIN/PRINCIPAL SUITE');
  console.log('='.repeat(80));

  const suffix = Date.now().toString().slice(-6);
  const phones = {
    missingTest: `95010${suffix.slice(-5)}`,
    fullTimeApi: `95110${suffix.slice(-5)}`,
    partTimeApi: `95220${suffix.slice(-5)}`,
    fullTimeUi: `95330${suffix.slice(-5)}`,
    partTimeUi: `95440${suffix.slice(-5)}`,
    otherInst: `95550${suffix.slice(-5)}`,
    admin: `95660${suffix.slice(-5)}`
  };

  let createdIds = [];
  let serverObj = null;
  let browser = null;

  try {
    // 1. Verify Migration 032 column exists cleanly and preserves legacy users
    const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
    assert(cols.includes('employment_type'), 'users.employment_type column must exist');

    // Seed Admin + Institute 2 staff to verify Admin/Principal view & scoping
    const adminId = db.prepare(`
      INSERT INTO users (employee_id, name, phone, role, department, status, institute_id)
      VALUES (?, 'EmpType Admin Tester', ?, 'admin', 'Administration', 'active', 1)
    `).run(`ET-ADM-${suffix}`, phones.admin).lastInsertRowid;
    const otherInstStaffId = db.prepare(`
      INSERT INTO users (employee_id, name, phone, role, department, designation, employment_type, status, institute_id)
      VALUES (?, 'HighSchool PartTime Staff', ?, 'staff', 'Science', 'Lecturer', 'Part-Time', 'active', 2)
    `).run(`ET-HS-${suffix}`, phones.otherInst).lastInsertRowid;
    createdIds.push(adminId, otherInstStaffId);

    // 2. Backend Validation & Persistence Checks
    const missingRes = createMockRes();
    authController.register({
      body: {
        firstName: 'Missing',
        lastName: 'EmpType',
        mobile: phones.missingTest,
        instituteId: 1,
        departmentName: 'Physics'
      }
    }, missingRes);
    assert.strictEqual(missingRes.getStatus(), 400, 'Registration without Employment Type must be rejected with 400');

    const invalidRes = createMockRes();
    authController.register({
      body: {
        firstName: 'Invalid',
        lastName: 'EmpType',
        mobile: phones.missingTest,
        instituteId: 1,
        departmentName: 'Physics',
        employmentType: 'Contract'
      }
    }, invalidRes);
    assert.strictEqual(invalidRes.getStatus(), 400, 'Invalid Employment Type must be rejected with 400');

    // Register Full-Time via API
    const regFullRes = createMockRes();
    authController.register({
      body: {
        firstName: 'Anita',
        lastName: 'Kulkarni',
        mobile: phones.fullTimeApi,
        instituteId: 1,
        collegeName: "CLE Society's Degree College, Chikodi",
        departmentName: 'Computer Science',
        designation: 'Assistant Professor',
        employmentType: 'Full-Time'
      }
    }, regFullRes);
    assert.strictEqual(regFullRes.getStatus(), 201, 'Full-Time registration must succeed (201)');
    const fullApiRow = db.prepare('SELECT * FROM users WHERE phone = ?').get(phones.fullTimeApi);
    assert.strictEqual(fullApiRow.employment_type, 'Full-Time', 'SQLite must store Full-Time');
    createdIds.push(fullApiRow.id);

    // Register Part-Time via API
    const regPartRes = createMockRes();
    authController.register({
      body: {
        firstName: 'Ramesh',
        lastName: 'Patil',
        mobile: phones.partTimeApi,
        instituteId: 1,
        collegeName: "CLE Society's Degree College, Chikodi",
        departmentName: 'Mathematics',
        designation: 'Visiting Lecturer',
        employmentType: 'Part-Time'
      }
    }, regPartRes);
    assert.strictEqual(regPartRes.getStatus(), 201, 'Part-Time registration must succeed (201)');
    const partApiRow = db.prepare('SELECT * FROM users WHERE phone = ?').get(phones.partTimeApi);
    assert.strictEqual(partApiRow.employment_type, 'Part-Time', 'SQLite must store Part-Time');
    createdIds.push(partApiRow.id);

    // Verify retrieval via verifyToken & Daily Report / Staff List
    const vtRes = createMockRes();
    authController.verifyToken({ user: { id: fullApiRow.id, role: 'staff', employeeId: fullApiRow.employee_id, phone: fullApiRow.phone } }, vtRes);
    assert.strictEqual(vtRes.getData().user.employment_type, 'Full-Time');

    const staffListRes = createMockRes();
    reportController.getStaffList({ user: { id: 2, role: 'hoi', instituteId: 1 } }, staffListRes);
    const apiFoundFull = staffListRes.getData().staff.find((s) => s.id === fullApiRow.id);
    const apiFoundPart = staffListRes.getData().staff.find((s) => s.id === partApiRow.id);
    assert.strictEqual(apiFoundFull.employment_type, 'Full-Time');
    assert.strictEqual(apiFoundPart.employment_type, 'Part-Time');

    // Verify Principal cannot edit staff in another institute
    const crossUpdateRes = createMockRes();
    authController.updateProfile({
      user: { id: 2, role: 'hoi', instituteId: 1 },
      body: { targetUserId: otherInstStaffId, employmentType: 'Full-Time' }
    }, crossUpdateRes);
    assert.strictEqual(crossUpdateRes.getStatus(), 403, 'Principal Inst 1 cannot edit Inst 2 staff');
    console.log('[PASS] 1. Schema migration, required validation, Full-Time/Part-Time API registration, retrieval & institute guard');

    // 3. Browser E2E UI Tests: Registration Form Position & Dropdown, Profile Edit & Re-Login, Admin & Principal Views
    serverObj = await startTestServer();
    browser = await chromium.launch({ headless: true });

    // Test responsive layout & form registration for Full-Time (Desktop) & Part-Time (Mobile)
    for (const scenario of [
      { vp: { width: 1280, height: 900 }, name: 'Desktop', first: 'Priya', last: 'Desai', empType: 'Full-Time', phone: phones.fullTimeUi },
      { vp: { width: 390, height: 844 }, name: 'Mobile', first: 'Suresh', last: 'Naik', empType: 'Part-Time', phone: phones.partTimeUi }
    ]) {
      const ctx = await browser.newContext({ viewport: scenario.vp });
      const page = await ctx.newPage();
      await attachApiProxy(page, serverObj.url);

      await page.goto(`${serverObj.url}/register`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="register-employment-type"]', { timeout: 10000 });

      // Verify exact position (below Designation / Post, above Official Mobile Number), tag <select>, exact options, right arrow, height parity & no overflow
      const formInspect = await page.evaluate(() => {
        const desigBox = document.getElementById('designation').getBoundingClientRect();
        const empSel = document.querySelector('[data-testid="register-employment-type"]');
        const empBox = empSel.getBoundingClientRect();
        const mobileBox = document.getElementById('mobile').getBoundingClientRect();
        const label = document.querySelector('label[for="employmentType"]');
        const options = Array.from(empSel.options).map((o) => o.textContent.trim());
        const wrapper = empSel.parentElement;
        const wrapperBox = wrapper.getBoundingClientRect();
        const desigWrapperBox = document.getElementById('designation').parentElement.getBoundingClientRect();
        const arrowSvg = wrapper.querySelector(':scope > svg');

        return {
          tagName: empSel.tagName,
          labelText: label?.innerText?.trim(),
          options,
          belowDesignation: empBox.top > desigBox.bottom,
          aboveMobile: empBox.bottom < mobileBox.top,
          heightDiff: Math.abs(wrapperBox.height - desigWrapperBox.height),
          hasRightArrow: Boolean(arrowSvg && arrowSvg.getBoundingClientRect().left > empBox.left + empBox.width * 0.5),
          overflowPx: document.documentElement.scrollWidth - window.innerWidth
        };
      });

      assert.strictEqual(formInspect.tagName, 'SELECT', 'Employment Type must be a <select> dropdown');
      assert.strictEqual(formInspect.labelText, 'EMPLOYMENT TYPE', 'Field label must render EMPLOYMENT TYPE');
      assert.deepStrictEqual(
        formInspect.options,
        ['Select Employment Type', 'Full-Time', 'Part-Time'],
        'Dropdown options must match exact required list'
      );
      assert(formInspect.belowDesignation, 'Employment Type must appear below Designation / Post');
      assert(formInspect.aboveMobile, 'Employment Type must appear above Official Mobile Number');
      assert(formInspect.heightDiff <= 3, `Employment Type height must match input design (diff=${formInspect.heightDiff})`);
      assert(formInspect.hasRightArrow, 'Dropdown must render right-side arrow icon');
      assert(formInspect.overflowPx <= 2, `[${scenario.name}] Must have zero horizontal overflow`);

      await page.fill('#firstName', scenario.first);
      await page.fill('#lastName', scenario.last);
      await page.selectOption('#collegeName', '1');
      await page.fill('#departmentName', 'Computer Science');
      await page.fill('#designation', 'Assistant Professor');
      await page.selectOption('[data-testid="register-employment-type"]', scenario.empType);
      await page.fill('#mobile', scenario.phone);
      await page.click('button[type="submit"]');

      await page.waitForSelector('text=Registration Completed!', { timeout: 10000 });
      const createdRow = db.prepare('SELECT * FROM users WHERE phone = ?').get(scenario.phone);
      assert.ok(createdRow, `User ${scenario.phone} must persist in SQLite`);
      assert.strictEqual(createdRow.employment_type, scenario.empType);
      createdIds.push(createdRow.id);

      await ctx.close();
      console.log(`[PASS] 2 (${scenario.name}): Registration UI validated (<select>, label, order, arrow) & saved ${scenario.empType}`);
    }

    // Also quick tablet responsiveness verification on /register
    const tabCtx = await browser.newContext({ viewport: { width: 768, height: 1024 } });
    const tabPage = await tabCtx.newPage();
    await attachApiProxy(tabPage, serverObj.url);
    await tabPage.goto(`${serverObj.url}/register`, { waitUntil: 'domcontentloaded' });
    await tabPage.waitForSelector('[data-testid="register-employment-type"]', { timeout: 10000 });
    const tabOverflow = await tabPage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert(tabOverflow <= 2, `Tablet register page must not overflow (got ${tabOverflow}px)`);
    await tabCtx.close();

    // 4. Staff Profile Display, Edit, Refresh & Logout/Login Persistence
    const fullUiUser = db.prepare('SELECT * FROM users WHERE phone = ?').get(phones.fullTimeUi);
    const fullToken = jwt.sign(
      { id: fullUiUser.id, role: 'staff', employeeId: fullUiUser.employee_id, phone: fullUiUser.phone },
      process.env.JWT_SECRET,
      { expiresIn: '1d' }
    );

    const profCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const profPage = await profCtx.newPage();
    await attachApiProxy(profPage, serverObj.url);
    await profPage.addInitScript(({ token, userObj }) => {
      localStorage.setItem('token', token);
      localStorage.setItem('user', JSON.stringify(userObj));
    }, { token: fullToken, userObj: fullUiUser });

    await profPage.goto(`${serverObj.url}/profile`, { waitUntil: 'domcontentloaded' });
    await profPage.waitForSelector('[data-testid="display-profile-employment-type"]', { timeout: 10000 });
    assert.strictEqual(
      await profPage.locator('[data-testid="display-profile-employment-type"]').innerText(),
      'Full-Time'
    );

    // Edit Employment Type on Profile from Full-Time -> Part-Time
    await profPage.click('[data-testid="edit-profile-btn"]');
    await profPage.selectOption('[data-testid="profile-employment-type-select"]', 'Part-Time');
    await profPage.click('button[type="submit"]');
    await profPage.waitForSelector('[data-testid="profile-success-alert"]', { timeout: 10000 });
    assert.strictEqual(
      await profPage.locator('[data-testid="display-profile-employment-type"]').innerText(),
      'Part-Time'
    );

    // Refresh & re-login simulation
    await profPage.reload({ waitUntil: 'domcontentloaded' });
    await profPage.waitForSelector('[data-testid="display-profile-employment-type"]', { timeout: 10000 });
    assert.strictEqual(
      await profPage.locator('[data-testid="display-profile-employment-type"]').innerText(),
      'Part-Time'
    );
    await profCtx.close();
    console.log('[PASS] 3. Staff profile displays Employment Type, supports editing, and persists after reload/re-login');

    // 5. Admin & Principal Staff Management Views + Inline Edit
    const adminToken = jwt.sign({ id: adminId, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1d' });
    const admCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const admPage = await admCtx.newPage();
    await attachApiProxy(admPage, serverObj.url);
    await admPage.addInitScript(({ token, user }) => {
      localStorage.setItem('token', token);
      localStorage.setItem('user', JSON.stringify(user));
    }, { token: adminToken, user: { id: adminId, name: 'EmpType Admin Tester', role: 'admin' } });

    await admPage.goto(`${serverObj.url}/dashboard`, { waitUntil: 'domcontentloaded' });
    await admPage.waitForSelector(`[data-testid="admin-staff-employment-type-${fullUiUser.id}"]`, { timeout: 10000 });
    assert.strictEqual(
      await admPage.locator(`[data-testid="admin-staff-employment-type-${fullUiUser.id}"]`).inputValue(),
      'Part-Time'
    );

    // Admin opens Total Staff Modal & edits back to Full-Time
    await admPage.click('[data-testid="admin-card-total-staff"]');
    await admPage.waitForSelector(`[data-testid="modal-staff-employment-type-${fullUiUser.id}"]`, { timeout: 10000 });
    await admPage.selectOption(`[data-testid="modal-staff-employment-type-${fullUiUser.id}"]`, 'Full-Time');
    await admPage.waitForFunction(
      (id) => {
        const el = document.querySelector(`[data-testid="admin-staff-employment-type-${id}"]`);
        return el && el.value === 'Full-Time';
      },
      fullUiUser.id,
      { timeout: 6000 }
    );
    assert.strictEqual(
      db.prepare('SELECT employment_type FROM users WHERE id = ?').get(fullUiUser.id).employment_type,
      'Full-Time'
    );
    await admCtx.close();

    // Principal Inst 1 checks Total Staff modal (sees Inst 1 staff's Full-Time/Part-Time, excludes Inst 2 staff)
    const prinToken = jwt.sign({ id: 2, role: 'hoi', instituteId: 1 }, process.env.JWT_SECRET, { expiresIn: '1d' });
    const prinCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const prinPage = await prinCtx.newPage();
    await attachApiProxy(prinPage, serverObj.url);
    await prinPage.addInitScript(({ token, user }) => {
      localStorage.setItem('token', token);
      localStorage.setItem('user', JSON.stringify(user));
    }, { token: prinToken, user: { id: 2, name: 'Principal', role: 'hoi', instituteId: 1 } });

    await prinPage.goto(`${serverObj.url}/dashboard`, { waitUntil: 'domcontentloaded' });
    await prinPage.click('[data-testid="card-total-staff"]');
    await prinPage.waitForSelector(`[data-testid="modal-staff-employment-type-${fullUiUser.id}"]`, { timeout: 10000 });
    assert.strictEqual(
      await prinPage.locator(`[data-testid="modal-staff-employment-type-${fullUiUser.id}"]`).inputValue(),
      'Full-Time'
    );
    assert.strictEqual(
      await prinPage.locator(`[data-testid="modal-staff-employment-type-${partApiRow.id}"]`).inputValue(),
      'Part-Time'
    );
    assert.strictEqual(
      await prinPage.locator(`[data-testid="modal-staff-employment-type-${otherInstStaffId}"]`).count(),
      0,
      'Principal Inst 1 modal must exclude Inst 2 staff'
    );
    await prinCtx.close();
    console.log('[PASS] 4. Admin & Principal views display & edit Employment Type with strict institute scoping');

    console.log('='.repeat(80));
    console.log('ALL EMPLOYMENT TYPE TESTS PASSED SUCCESSFULLY!');
    console.log('='.repeat(80));
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (serverObj) serverObj.server.close();
    if (createdIds.length > 0) {
      const placeholders = createdIds.map(() => '?').join(',');
      db.prepare(`DELETE FROM user_sessions WHERE user_id IN (${placeholders})`).run(...createdIds);
      db.prepare(`DELETE FROM users WHERE id IN (${placeholders})`).run(...createdIds);
    }
  }
}

runTests().catch((err) => {
  console.error('TEST FAILURE:', err);
  process.exit(1);
});

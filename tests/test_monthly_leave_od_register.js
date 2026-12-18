const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const ExcelJS = require('../backend/node_modules/exceljs');
const { chromium } = require('@playwright/test');
const db = require('../backend/database');
const requestController = require('../backend/controllers/requestController');
const reportController = require('../backend/controllers/reportController');

const distDir = path.resolve(__dirname, '../frontend/dist');
const mimeTypes = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.json': 'application/json'
};

function startStaticServer() {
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
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

function invokeController(fn, req) {
  return new Promise((resolve) => {
    let statusCode = 200;
    const res = {
      status(code) { statusCode = code; return res; },
      json(body) { resolve({ statusCode, body }); return res; }
    };
    fn(req, res);
  });
}

(async () => {
  console.log('[TEST] Verifying Monthly Leave & OD Register (Backend, DB, Permissions, Excel, UI)...');

  // 1. Verify schema columns created_at exist on leaves and od_requests
  const leaveCols = db.prepare('PRAGMA table_info(leaves)').all().map(c => c.name);
  const odCols = db.prepare('PRAGMA table_info(od_requests)').all().map(c => c.name);
  assert(leaveCols.includes('created_at'), 'leaves table must have created_at');
  assert(odCols.includes('created_at'), 'od_requests table must have created_at');

  const staff = db.prepare("SELECT * FROM users WHERE LOWER(role) = 'staff' AND status IN ('active', 'approved') LIMIT 1").get();
  const principal = db.prepare("SELECT * FROM users WHERE LOWER(role) IN ('hoi', 'principal') LIMIT 1").get();
  const admin = db.prepare("SELECT * FROM users WHERE LOWER(role) = 'admin' LIMIT 1").get();
  assert(staff && principal && admin, 'Staff, Principal, and Admin users must exist');

  // 2. Submit Leave & OD applications via controller (in future synthetic month 2027-03 and cross-month 2027-03-30..2027-04-02)
  const applyLeavePending = await invokeController(requestController.applyLeave, {
    user: staff,
    body: { type: 'Casual', start_date: '2027-03-05', end_date: '2027-03-06', reason: 'Pending Family Function' }
  });
  assert.strictEqual(applyLeavePending.statusCode, 200);
  const leavePendingId = applyLeavePending.body.id;

  const applyLeaveApprove = await invokeController(requestController.applyLeave, {
    user: staff,
    body: { type: 'Earned', start_date: '2027-03-30', end_date: '2027-04-02', reason: 'Cross-month Seminar' }
  });
  assert.strictEqual(applyLeaveApprove.statusCode, 200);
  const leaveApprovedId = applyLeaveApprove.body.id;

  const applyLeaveReject = await invokeController(requestController.applyLeave, {
    user: staff,
    body: { type: 'Sick', start_date: '2027-03-10', end_date: '2027-03-10', reason: 'Rejected Test Leave' }
  });
  assert.strictEqual(applyLeaveReject.statusCode, 200);
  const leaveRejectedId = applyLeaveReject.body.id;

  const applyPrincipalLeave = await invokeController(requestController.applyLeave, {
    user: principal,
    body: { type: 'Casual', start_date: '2027-03-12', end_date: '2027-03-12', reason: 'Principal Official Leave' }
  });
  assert.strictEqual(applyPrincipalLeave.statusCode, 200);
  const principalLeaveId = applyPrincipalLeave.body.id;

  const applyOdPending = await invokeController(requestController.applyOD, {
    user: staff,
    body: { purpose: 'Pending Inspection', place: 'Belagavi', date: '2027-03-15' }
  });
  assert.strictEqual(applyOdPending.statusCode, 200);
  const odPendingId = applyOdPending.body.id;

  // Duplicate OD check
  const dupOd = await invokeController(requestController.applyOD, {
    user: staff,
    body: { purpose: 'Pending Inspection', place: 'Belagavi', date: '2027-03-15' }
  });
  assert.strictEqual(dupOd.statusCode, 400, 'Exact duplicate non-rejected OD must be rejected');

  const applyOdApprove = await invokeController(requestController.applyOD, {
    user: staff,
    body: { purpose: 'University Board', place: 'Dharwad', date: '2027-03-18' }
  });
  assert.strictEqual(applyOdApprove.statusCode, 200);
  const odApprovedId = applyOdApprove.body.id;

  const applyOdReject = await invokeController(requestController.applyOD, {
    user: staff,
    body: { purpose: 'Rejected Trip', place: 'Hubballi', date: '2027-03-20' }
  });
  assert.strictEqual(applyOdReject.statusCode, 200);
  const odRejectedId = applyOdReject.body.id;

  try {
    // 3. Approve and Reject target items; confirm records remain permanently in DB
    await invokeController(requestController.updateLeaveStatus, {
      user: admin, params: { id: leaveApprovedId }, body: { status: 'approved' }
    });
    await invokeController(requestController.updateLeaveStatus, {
      user: admin, params: { id: leaveRejectedId }, body: { status: 'rejected' }
    });
    await invokeController(requestController.updateODStatus, {
      user: admin, params: { id: odApprovedId }, body: { status: 'approved' }
    });
    await invokeController(requestController.updateODStatus, {
      user: admin, params: { id: odRejectedId }, body: { status: 'rejected' }
    });

    // 4. Verify Monthly Leave & OD Register API for Admin & Principal (March 2027 & April 2027)
    const adminMarch = (await invokeController(reportController.getMonthlyLeaveODRegister, {
      user: admin, query: { month: '3', year: '2027' }
    })).body;

    assert(adminMarch.pending.some(i => i.uid === `leave-${leavePendingId}`), 'March Pending must include staff pending leave');
    assert(adminMarch.pending.some(i => i.uid === `od-${odPendingId}`), 'March Pending must include staff pending OD');
    assert(adminMarch.pending.some(i => i.uid === `leave-${principalLeaveId}`), 'Admin March Pending must include Principal leave');
    assert(adminMarch.approved.some(i => i.uid === `leave-${leaveApprovedId}` && i.durationDays === 4 && i.daysInSelectedMonth === 2), 'Cross-month leave must show durationDays=4 and daysInSelectedMonth=2 in March');
    assert(adminMarch.approved.some(i => i.uid === `od-${odApprovedId}`), 'March Approved must include approved OD');
    assert(adminMarch.rejected.some(i => i.uid === `leave-${leaveRejectedId}`), 'March Rejected must include rejected leave');
    assert(adminMarch.rejected.some(i => i.uid === `od-${odRejectedId}`), 'March Rejected must include rejected OD');

    const staffRowMarch = adminMarch.staffSummary.find(s => s.id === staff.id);
    assert(staffRowMarch, 'Staff summary row must exist');
    assert.strictEqual(staffRowMarch.totalLeaveDays, 2, 'March approved leave days for cross-month leave (Mar 30-31) must be 2');
    assert.strictEqual(staffRowMarch.totalODDays, 1, 'March approved OD days must be 1');

    // Principal must NOT see Principal's own leave
    const principalMarch = (await invokeController(reportController.getMonthlyLeaveODRegister, {
      user: { ...principal, instituteId: 1 }, query: { month: '3', year: '2027' }
    })).body;
    assert(!principalMarch.pending.some(i => i.uid === `leave-${principalLeaveId}`), 'Principal must not see own Principal leave');
    assert(principalMarch.approved.some(i => i.uid === `leave-${leaveApprovedId}`), 'Principal must see approved staff leave');

    // April 2027 must capture the Apr 1-2 portion (2 days) of the cross-month leave
    const adminApril = (await invokeController(reportController.getMonthlyLeaveODRegister, {
      user: admin, query: { month: '4', year: '2027' }
    })).body;
    const staffRowApril = adminApril.staffSummary.find(s => s.id === staff.id);
    assert.strictEqual(staffRowApril.totalLeaveDays, 2, 'April approved leave days for cross-month leave (Apr 1-2) must be 2');

    // 5. Excel export verification
    const chunks = [];
    const mockRes = {
      headers: {},
      setHeader(k, v) { this.headers[k] = v; },
      write(chunk) { chunks.push(Buffer.from(chunk)); return true; },
      end(chunk) { if (chunk) chunks.push(Buffer.from(chunk)); },
      on() {}, once() {}, emit() {}, removeListener() {}
    };
    await reportController.downloadMonthlyLeaveODRegister(
      { user: admin, query: { month: '3', year: '2027' } },
      mockRes
    );
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.concat(chunks));
    assert(wb.getWorksheet('Staff Summary'), 'Excel must have Staff Summary sheet');
    assert(wb.getWorksheet('Pending Applications'), 'Excel must have Pending Applications sheet');
    assert(wb.getWorksheet('Approved Applications'), 'Excel must have Approved Applications sheet');
    assert(wb.getWorksheet('Rejected Applications'), 'Excel must have Rejected Applications sheet');

    const summaryLines = [];
    wb.getWorksheet('Staff Summary').eachRow(r => summaryLines.push(r.values.filter(v => v !== undefined && v !== null).join(' | ')));
    assert(summaryLines.join('\n').includes(`${staff.name} |`), 'Excel Staff Summary must include staff row');

    // 6. Browser UI test on Admin & Principal Dashboards + /reports?tab=leave-od
    const { server, url } = await startStaticServer();
    const browser = await chromium.launch({ headless: true });
    try {
      for (const roleUser of [
        { id: admin.id, name: admin.name, phone: admin.phone, role: 'admin' },
        { id: principal.id, name: principal.name, phone: principal.phone, role: 'hoi', instituteId: 1 }
      ]) {
        const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
        const page = await context.newPage();

        await page.route('**/*', async (route) => {
          const u = new URL(route.request().url());
          if (u.pathname.startsWith('/api/')) {
            const p = u.pathname;
            const json = (b) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b) });
            if (p.endsWith('/auth/verify-token')) return json({ user: roleUser });
            if (p.includes('/reports/daily')) return json({ report: [], summary: { totalStaff: 1, present: 0, absent: 1, onLeave: 0, onOD: 0 } });
            if (p.includes('/reports/staff-count')) return json({ totalStaff: 1 });
            if (p.includes('/requests/leaves/all')) return json([]);
            if (p.includes('/requests/od/all')) return json([]);
            if (p.includes('/reports/monthly/leave-od')) {
              const m = u.searchParams.get('month');
              const y = u.searchParams.get('year');
              const out = await invokeController(reportController.getMonthlyLeaveODRegister, {
                user: roleUser, query: { month: m, year: y }
              });
              return json(out.body);
            }
            return json([]);
          }
          if (u.origin === url) {
            let filePath = path.join(distDir, u.pathname === '/' ? 'index.html' : u.pathname);
            if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
              filePath = path.join(distDir, 'index.html');
            }
            const ext = path.extname(filePath);
            return route.fulfill({ status: 200, contentType: mimeTypes[ext] || 'application/octet-stream', body: fs.readFileSync(filePath) });
          }
          return route.abort();
        });

        await page.goto(`${url}/login`, { waitUntil: 'domcontentloaded' });
        await page.evaluate((u) => {
          localStorage.setItem('token', 'valid-token');
          localStorage.setItem('user', JSON.stringify(u));
        }, roleUser);
        await page.goto(`${url}/dashboard`, { waitUntil: 'networkidle' });

        // Click Monthly Leave & OD Report link on Dashboard
        await page.getByTestId('dashboard-monthly-leave-od-link').click();
        await page.waitForURL('**/reports?tab=leave-od');
        await page.getByTestId('monthly-leave-od-register').waitFor({ state: 'visible' });

        // Filter to March 2027
        await page.locator('#report-month').fill('3');
        await page.locator('#report-year').fill('2027');
        await page.getByTestId(`register-row-pending-leave-${leavePendingId}`).waitFor({ state: 'visible' });
        await page.getByTestId(`register-row-approved-leave-${leaveApprovedId}`).waitFor({ state: 'visible' });
        await page.getByTestId(`register-row-rejected-leave-${leaveRejectedId}`).waitFor({ state: 'visible' });
        await page.getByTestId(`register-row-pending-od-${odPendingId}`).waitFor({ state: 'visible' });
        await page.getByTestId(`register-row-approved-od-${odApprovedId}`).waitFor({ state: 'visible' });
        await page.getByTestId(`register-row-rejected-od-${odRejectedId}`).waitFor({ state: 'visible' });

        const staffSummaryText = await page.getByTestId(`leave-od-staff-row-${staff.id}`).innerText();
        assert(staffSummaryText.includes('2') && staffSummaryText.includes('1'), `Staff summary must display 2 Leave days and 1 OD day, got: ${staffSummaryText}`);

        // Reload and confirm persistence
        await page.reload({ waitUntil: 'networkidle' });
        await page.locator('#report-month').fill('3');
        await page.locator('#report-year').fill('2027');
        await page.getByTestId(`register-row-approved-leave-${leaveApprovedId}`).waitFor({ state: 'visible' });

        console.log(`[PASS] Chromium UI verified for ${roleUser.role}: Dashboard link -> Monthly Leave & OD Register.`);
        await context.close();
      }
    } finally {
      await browser.close();
      server.close();
    }
  } finally {
    const leaveIds = [leavePendingId, leaveApprovedId, leaveRejectedId, principalLeaveId];
    const odIds = [odPendingId, odApprovedId, odRejectedId];
    db.prepare(`DELETE FROM approval_audit_logs WHERE (request_type = 'leave' AND request_id IN (${leaveIds.map(() => '?').join(',')})) OR (request_type = 'od' AND request_id IN (${odIds.map(() => '?').join(',')}))`).run(...leaveIds, ...odIds);
    db.prepare(`DELETE FROM leaves WHERE id IN (${leaveIds.map(() => '?').join(',')})`).run(...leaveIds);
    db.prepare(`DELETE FROM od_requests WHERE id IN (${odIds.map(() => '?').join(',')})`).run(...odIds);
  }

  console.log('[TEST SUCCESS] Monthly Leave & OD Register verified across DB, API, Excel, and UI!');
  process.exit(0);
})();

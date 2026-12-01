const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('@playwright/test');
const db = require('../backend/database');
const requestController = require('../backend/controllers/requestController');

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
      status(code) {
        statusCode = code;
        return res;
      },
      json(body) {
        resolve({ statusCode, body });
        return res;
      }
    };
    fn(req, res);
  });
}

(async () => {
  console.log('[TEST] Starting Backend & Frontend Leave/OD Approval Buttons Verification...');

  // PART A: Backend duplicate approval/rejection prevention test
  const staff = db.prepare("SELECT * FROM users WHERE LOWER(role) = 'staff' LIMIT 1").get();
  assert(staff, 'Active staff record must exist in DB');
  const todayStr = new Date().toISOString().split('T')[0];

  const leaveApproveId = db.prepare(
    "INSERT INTO leaves (user_id, type, start_date, end_date, reason, status, role) VALUES (?, 'Casual', ?, ?, 'Button Guard Leave 1', 'pending', 'STAFF')"
  ).run(staff.id, todayStr, todayStr).lastInsertRowid;

  const leaveRejectId = db.prepare(
    "INSERT INTO leaves (user_id, type, start_date, end_date, reason, status, role) VALUES (?, 'Medical', ?, ?, 'Button Guard Leave 2', 'pending', 'STAFF')"
  ).run(staff.id, todayStr, todayStr).lastInsertRowid;

  const odApproveId = db.prepare(
    "INSERT INTO od_requests (user_id, purpose, place, date, status, role) VALUES (?, 'Button Guard OD 1', 'Belagavi', ?, 'pending', 'STAFF')"
  ).run(staff.id, todayStr).lastInsertRowid;

  const odRejectId = db.prepare(
    "INSERT INTO od_requests (user_id, purpose, place, date, status, role) VALUES (?, 'Button Guard OD 2', 'Hubballi', ?, 'pending', 'STAFF')"
  ).run(staff.id, todayStr).lastInsertRowid;

  try {
    const adminReqUser = { id: 155, role: 'admin' };

    // 1. Pending -> Approved works
    const resL1 = await invokeController(requestController.updateLeaveStatus, {
      user: adminReqUser,
      params: { id: leaveApproveId },
      body: { status: 'approved' }
    });
    assert.strictEqual(resL1.statusCode, 200, 'Pending leave approval must succeed');

    // Duplicate Reject or Approve on already approved leave must fail with 409
    const dupL1Reject = await invokeController(requestController.updateLeaveStatus, {
      user: adminReqUser,
      params: { id: leaveApproveId },
      body: { status: 'rejected' }
    });
    assert.strictEqual(dupL1Reject.statusCode, 409, 'Rejecting already-approved leave must return 409');
    const dupL1Approve = await invokeController(requestController.updateLeaveStatus, {
      user: adminReqUser,
      params: { id: leaveApproveId },
      body: { status: 'approved' }
    });
    assert.strictEqual(dupL1Approve.statusCode, 409, 'Re-approving already-approved leave must return 409');
    assert.strictEqual(db.prepare('SELECT status FROM leaves WHERE id = ?').get(leaveApproveId).status, 'approved');

    // 2. Pending -> Rejected works; duplicate Approve/Reject blocked
    const resL2 = await invokeController(requestController.updateLeaveStatus, {
      user: adminReqUser,
      params: { id: leaveRejectId },
      body: { status: 'rejected' }
    });
    assert.strictEqual(resL2.statusCode, 200, 'Pending leave rejection must succeed');

    const dupL2Approve = await invokeController(requestController.updateLeaveStatus, {
      user: adminReqUser,
      params: { id: leaveRejectId },
      body: { status: 'approved' }
    });
    assert.strictEqual(dupL2Approve.statusCode, 409, 'Approving already-rejected leave must return 409');
    assert.strictEqual(db.prepare('SELECT status FROM leaves WHERE id = ?').get(leaveRejectId).status, 'rejected');

    // 3. Pending OD -> Approved works; duplicate blocked
    const resO1 = await invokeController(requestController.updateODStatus, {
      user: adminReqUser,
      params: { id: odApproveId },
      body: { status: 'approved' }
    });
    assert.strictEqual(resO1.statusCode, 200, 'Pending OD approval must succeed');

    const dupO1Reject = await invokeController(requestController.updateODStatus, {
      user: adminReqUser,
      params: { id: odApproveId },
      body: { status: 'rejected' }
    });
    assert.strictEqual(dupO1Reject.statusCode, 409, 'Rejecting already-approved OD must return 409');
    assert.strictEqual(db.prepare('SELECT status FROM od_requests WHERE id = ?').get(odApproveId).status, 'approved');

    // 4. Pending OD -> Rejected works; duplicate blocked
    const resO2 = await invokeController(requestController.updateODStatus, {
      user: adminReqUser,
      params: { id: odRejectId },
      body: { status: 'rejected' }
    });
    assert.strictEqual(resO2.statusCode, 200, 'Pending OD rejection must succeed');

    const dupO2Approve = await invokeController(requestController.updateODStatus, {
      user: adminReqUser,
      params: { id: odRejectId },
      body: { status: 'approved' }
    });
    assert.strictEqual(dupO2Approve.statusCode, 409, 'Approving already-rejected OD must return 409');
    assert.strictEqual(db.prepare('SELECT status FROM od_requests WHERE id = ?').get(odRejectId).status, 'rejected');

    console.log('[PASS] Backend 409 duplicate approval/rejection guards verified for Leaves and ODs.');
  } finally {
    db.prepare('DELETE FROM approval_audit_logs WHERE request_id IN (?, ?, ?, ?)').run(leaveApproveId, leaveRejectId, odApproveId, odRejectId);
    db.prepare('DELETE FROM leaves WHERE id IN (?, ?)').run(leaveApproveId, leaveRejectId);
    db.prepare('DELETE FROM od_requests WHERE id IN (?, ?)').run(odApproveId, odRejectId);
  }

  // PART B: Browser UI test across /leave-requests, /od-requests, and /dashboard
  const { server, url } = await startStaticServer();
  const browser = await chromium.launch({ headless: true });

  try {
    const adminUser = { id: 155, name: 'System Administrator', phone: '9448378417', role: 'admin' };
    let leavesState = [
      { id: 101, user_id: 1076, name: 'Sushma', role: 'STAFF', department: 'B.Sc.', type: 'Casual', start_date: todayStr, end_date: todayStr, reason: 'Pending leave', status: 'pending' },
      { id: 102, user_id: 1076, name: 'Sushma', role: 'STAFF', department: 'B.Sc.', type: 'Sick', start_date: todayStr, end_date: todayStr, reason: 'Approved leave', status: 'approved' },
      { id: 103, user_id: 1076, name: 'Sushma', role: 'STAFF', department: 'B.Sc.', type: 'Casual', start_date: todayStr, end_date: todayStr, reason: 'Rejected leave', status: 'rejected' },
      { id: 104, user_id: 1076, name: 'Sushma', role: 'STAFF', department: 'B.Sc.', type: 'Casual', start_date: todayStr, end_date: todayStr, reason: 'Second pending leave', status: 'pending' }
    ];
    let odsState = [
      { id: 201, user_id: 1076, name: 'Sushma', role: 'STAFF', department: 'B.Sc.', place: 'Belagavi', date: todayStr, purpose: 'Pending OD', status: 'pending' },
      { id: 202, user_id: 1076, name: 'Sushma', role: 'STAFF', department: 'B.Sc.', place: 'Hubballi', date: todayStr, purpose: 'Approved OD', status: 'approved' },
      { id: 203, user_id: 1076, name: 'Sushma', role: 'STAFF', department: 'B.Sc.', place: 'Dharwad', date: todayStr, purpose: 'Rejected OD', status: 'rejected' },
      { id: 204, user_id: 1076, name: 'Sushma', role: 'STAFF', department: 'B.Sc.', place: 'Bengaluru', date: todayStr, purpose: 'Second pending OD', status: 'pending' }
    ];

    const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    const page = await context.newPage();

    let nextConfirmAccept = true;
    const dialogMessages = [];
    page.on('dialog', async (dialog) => {
      dialogMessages.push(dialog.message());
      if (nextConfirmAccept) await dialog.accept();
      else await dialog.dismiss();
    });

    await page.route('**/*', async (route) => {
      const u = new URL(route.request().url());
      if (u.pathname.startsWith('/api/')) {
        const p = u.pathname;
        const method = route.request().method();
        const json = (b, st = 200) => route.fulfill({ status: st, contentType: 'application/json', body: JSON.stringify(b) });

        if (p.endsWith('/auth/verify-token')) return json({ user: adminUser });
        if (p.includes('/reports/daily')) return json({ report: [], summary: { totalStaff: 1, present: 0, absent: 1, onLeave: 0, onOD: 0 } });
        if (p.includes('/reports/staff-count')) return json({ totalStaff: 1 });
        if (p.endsWith('/requests/leaves/all')) return json(leavesState);
        if (p.endsWith('/requests/od/all')) return json(odsState);

        if (method === 'PUT' && p.includes('/requests/leaves/')) {
          const id = Number(p.split('/').pop());
          const body = route.request().postDataJSON();
          const row = leavesState.find(l => l.id === id);
          if (row.status !== 'pending') return json({ error: 'Duplicate action blocked' }, 409);
          leavesState = leavesState.map(l => l.id === id ? { ...l, status: body.status } : l);
          return json({ message: 'Leave updated' });
        }
        if (method === 'PUT' && p.includes('/requests/od/')) {
          const id = Number(p.split('/').pop());
          const body = route.request().postDataJSON();
          const row = odsState.find(o => o.id === id);
          if (row.status !== 'pending') return json({ error: 'Duplicate action blocked' }, 409);
          odsState = odsState.map(o => o.id === id ? { ...o, status: body.status } : o);
          return json({ message: 'OD updated' });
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
      localStorage.setItem('token', 'valid-admin-token');
      localStorage.setItem('user', JSON.stringify(u));
    }, adminUser);

    // Check /leave-requests
    await page.goto(`${url}/leave-requests`, { waitUntil: 'networkidle' });
    // Pending 101 shows both Approve and Reject
    assert.strictEqual(await page.getByTestId('approve-leave-101').isVisible(), true);
    assert.strictEqual(await page.getByTestId('reject-leave-101').isVisible(), true);
    // Approved 102 and Rejected 103 must show NEITHER button
    assert.strictEqual(await page.getByTestId('approve-leave-102').count(), 0);
    assert.strictEqual(await page.getByTestId('reject-leave-102').count(), 0);
    assert.strictEqual(await page.getByTestId('approve-leave-103').count(), 0);
    assert.strictEqual(await page.getByTestId('reject-leave-103').count(), 0);

    // Dismiss Approve confirmation on 101 -> stays pending with buttons still visible
    nextConfirmAccept = false;
    await page.getByTestId('approve-leave-101').click();
    assert(dialogMessages.some(m => m.toLowerCase().includes('approve')), 'Confirmation dialog must appear on Approve click');
    assert.strictEqual(await page.getByTestId('approve-leave-101').isVisible(), true);
    assert.strictEqual(await page.getByTestId('reject-leave-101').isVisible(), true);

    // Accept Approve confirmation on 101 -> both buttons disappear immediately
    nextConfirmAccept = true;
    await page.getByTestId('approve-leave-101').click();
    await page.waitForTimeout(200);
    assert.strictEqual(await page.getByTestId('approve-leave-101').count(), 0);
    assert.strictEqual(await page.getByTestId('reject-leave-101').count(), 0);

    // Reject 104 -> both buttons disappear immediately
    await page.getByTestId('reject-leave-104').click();
    await page.waitForTimeout(200);
    assert.strictEqual(await page.getByTestId('approve-leave-104').count(), 0);
    assert.strictEqual(await page.getByTestId('reject-leave-104').count(), 0);

    // Reload and confirm buttons stay hidden
    await page.reload({ waitUntil: 'networkidle' });
    assert.strictEqual(await page.getByTestId('approve-leave-101').count(), 0);
    assert.strictEqual(await page.getByTestId('reject-leave-101').count(), 0);
    assert.strictEqual(await page.getByTestId('approve-leave-104').count(), 0);
    assert.strictEqual(await page.getByTestId('reject-leave-104').count(), 0);

    // Check /od-requests
    await page.goto(`${url}/od-requests`, { waitUntil: 'networkidle' });
    assert.strictEqual(await page.getByTestId('approve-od-201').isVisible(), true);
    assert.strictEqual(await page.getByTestId('reject-od-201').isVisible(), true);
    assert.strictEqual(await page.getByTestId('approve-od-202').count(), 0);
    assert.strictEqual(await page.getByTestId('reject-od-202').count(), 0);
    assert.strictEqual(await page.getByTestId('approve-od-203').count(), 0);
    assert.strictEqual(await page.getByTestId('reject-od-203').count(), 0);

    // Dismiss Approve confirmation on 201
    nextConfirmAccept = false;
    await page.getByTestId('approve-od-201').click();
    assert.strictEqual(await page.getByTestId('approve-od-201').isVisible(), true);

    // Accept Approve confirmation on 201 -> both buttons disappear immediately
    nextConfirmAccept = true;
    await page.getByTestId('approve-od-201').click();
    await page.waitForTimeout(200);
    assert.strictEqual(await page.getByTestId('approve-od-201').count(), 0);
    assert.strictEqual(await page.getByTestId('reject-od-201').count(), 0);

    // Reject 204 -> both buttons disappear immediately
    await page.getByTestId('reject-od-204').click();
    await page.waitForTimeout(200);
    assert.strictEqual(await page.getByTestId('approve-od-204').count(), 0);
    assert.strictEqual(await page.getByTestId('reject-od-204').count(), 0);

    // Reload /od-requests and confirm persistence
    await page.reload({ waitUntil: 'networkidle' });
    assert.strictEqual(await page.getByTestId('approve-od-201').count(), 0);
    assert.strictEqual(await page.getByTestId('reject-od-204').count(), 0);

    console.log('[TEST SUCCESS] All Pending, Approved, Rejected states, confirmation popup, immediate button hiding, and duplicate guards verified!');
    await context.close();
  } finally {
    await browser.close();
    server.close();
  }
  process.exit(0);
})();

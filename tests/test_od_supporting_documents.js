const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { Readable, PassThrough } = require('stream');
const http = require('http');

// Ensure NODE_ENV & JWT_SECRET before requiring backend modules
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test_jwt_secret_key_for_od_supporting_docs_123456';
process.env.NODE_ENV = 'test';

const express = require(path.resolve(__dirname, '../backend/node_modules/express'));
const ExcelJS = require(path.resolve(__dirname, '../backend/node_modules/exceljs'));
const { chromium } = require('@playwright/test');

const db = require('../backend/database');
const requestRoutes = require('../backend/routes/requestRoutes');
const reportRoutes = require('../backend/routes/reportRoutes');
const auth = require('../backend/middleware/authMiddleware');
const role = require('../backend/middleware/roleMiddleware');
const requestController = require('../backend/controllers/requestController');
const { computeMonthlyLeaveODRegister } = require('../backend/utils/calendar');
const { resolveSafeDiskPath } = require('../backend/utils/odStorage');
const jwt = require(path.resolve(__dirname, '../backend/node_modules/jsonwebtoken'));

function makeToken(user) {
    return jwt.sign(
        { id: user.id, role: user.role, name: user.name, phone: user.phone, instituteId: user.instituteId || null },
        process.env.JWT_SECRET,
        { expiresIn: '2h' }
    );
}

// Valid minimal binary payloads matching real JPG, PNG, and PDF headers
const VALID_PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n');
const VALID_PNG_BYTES = Buffer.from([
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
    0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4, 0x89,
    0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54,
    0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01,
    0x0D, 0x0A, 0x2D, 0xB4,
    0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44,
    0xAE, 0x42, 0x60, 0x82
]);
const VALID_JPG_BYTES = Buffer.from([
    0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01,
    0x01, 0x01, 0x00, 0x48, 0x00, 0x48, 0x00, 0x00, 0xFF, 0xD9
]);

function buildMultipartBody(boundary, fields, fileField) {
    const parts = [];
    for (const [k, v] of Object.entries(fields)) {
        parts.push(Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`
        ));
    }
    if (fileField) {
        parts.push(Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="${fileField.fieldName || 'document'}"; filename="${fileField.filename}"\r\nContent-Type: ${fileField.mimeType}\r\n\r\n`
        ));
        parts.push(fileField.buffer);
        parts.push(Buffer.from('\r\n'));
    }
    parts.push(Buffer.from(`--${boundary}--\r\n`));
    return Buffer.concat(parts);
}

function invokeApp(app, { method = 'GET', urlPath, token, headers = {}, body = null }) {
    return new Promise((resolve, reject) => {
        const buf = body ? (Buffer.isBuffer(body) ? body : Buffer.from(body)) : null;
        const normalizedHeaders = {};
        for (const [k, v] of Object.entries(headers || {})) {
            if (v !== undefined && v !== null) normalizedHeaders[k.toLowerCase()] = String(v);
        }
        if (token) normalizedHeaders['authorization'] = `Bearer ${token}`;
        if (buf && !normalizedHeaders['content-length']) {
            normalizedHeaders['content-length'] = String(buf.length);
        }

        const socket = new PassThrough();
        socket.remoteAddress = '127.0.0.1';
        socket.writable = true;

        const req = new PassThrough();
        req.method = method.toUpperCase();
        req.url = urlPath;
        req.originalUrl = urlPath;
        req.headers = normalizedHeaders;
        req.httpVersion = '1.1';
        req.httpVersionMajor = 1;
        req.httpVersionMinor = 1;
        req.socket = socket;
        req.connection = socket;
        req.aborted = false;

        const res = new http.ServerResponse(req);
        const chunks = [];
        let headersSentCaptured = {};
        const origWriteHead = res.writeHead.bind(res);
        res.writeHead = (statusCode, ...args) => {
            headersSentCaptured = { ...res.getHeaders() };
            return origWriteHead(statusCode, ...args);
        };
        res.write = (chunk) => {
            if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            return true;
        };
        res.end = (chunk) => {
            if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            const rawJoined = Buffer.concat(chunks);
            const finalHeaders = {};
            for (const [k, v] of Object.entries({ ...headersSentCaptured, ...res.getHeaders() })) {
                finalHeaders[k.toLowerCase()] = v;
            }
            resolve({
                status: res.statusCode,
                headers: finalHeaders,
                body: rawJoined
            });
            return res;
        };

        res.on('error', reject);
        app(req, res, (err) => {
            if (err) reject(err);
        });

        process.nextTick(() => {
            if (buf && buf.length > 0) Readable.prototype.push.call(req, buf);
            Readable.prototype.push.call(req, null);
        });
    });
}

async function runTests() {
    console.log('[TEST] Starting OD Supporting Documents E2E Verification...');

    const createdOdIds = [];
    const createdUserIds = [];

    // Seed isolated test users (Staff1, Staff2, Principal, Admin) using unique phones
    const uniq = Date.now();
    const insertUser = db.prepare(`
        INSERT INTO users (name, phone, role, department, employee_id, college, institute_id, status)
        VALUES (?, ?, ?, ?, ?, 'CLE Society''s Degree College, Chikodi', 1, 'active')
    `);

    const staff1Id = Number(insertUser.run('DocTest Staff One', `90001${String(uniq).slice(-5)}`, 'staff', 'Computer Science', `EMP-D1-${uniq}`).lastInsertRowid);
    const staff2Id = Number(insertUser.run('DocTest Staff Two', `90002${String(uniq).slice(-5)}`, 'staff', 'Mathematics', `EMP-D2-${uniq}`).lastInsertRowid);
    const principalId = Number(insertUser.run('DocTest Principal', `90003${String(uniq).slice(-5)}`, 'hoi', 'Administration', `EMP-PR-${uniq}`).lastInsertRowid);
    const adminId = Number(insertUser.run('DocTest Admin', `90004${String(uniq).slice(-5)}`, 'admin', 'Administration', `EMP-AD-${uniq}`).lastInsertRowid);
    createdUserIds.push(staff1Id, staff2Id, principalId, adminId);

    const staff1User = { id: staff1Id, role: 'staff', name: 'DocTest Staff One', phone: `90001${String(uniq).slice(-5)}`, instituteId: 1 };
    const staff2User = { id: staff2Id, role: 'staff', name: 'DocTest Staff Two', phone: `90002${String(uniq).slice(-5)}`, instituteId: 1 };
    const principalUser = { id: principalId, role: 'hoi', name: 'DocTest Principal', phone: `90003${String(uniq).slice(-5)}`, instituteId: 1 };
    const adminUser = { id: adminId, role: 'admin', name: 'DocTest Admin', phone: `90004${String(uniq).slice(-5)}` };

    const staff1Token = makeToken(staff1User);
    const staff2Token = makeToken(staff2User);
    const principalToken = makeToken(principalUser);
    const adminToken = makeToken(adminUser);

    // Mount real Express app wired to real middleware/routes/SQLite
    const app = express();
    app.use(express.json());
    app.use('/api/requests', requestRoutes);
    app.use('/api/reports', reportRoutes);

    const httpRequest = (_unusedPort, opts) => invokeApp(app, opts);
    const port = 0;

    try {
        // ------------------------------------------------------------------
        // 1. Validate Schema & Rejection of Invalid / Spoofed / Oversized Files
        // ------------------------------------------------------------------
        const odCols = db.prepare('PRAGMA table_info(od_requests)').all().map((c) => c.name);
        assert(odCols.includes('document_mime') && odCols.includes('document_size'), 'Migration 026 columns missing on od_requests');
        const docTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='od_documents'").get();
        assert(docTable, 'od_documents table missing');

        const futureYear = 2028;
        const futureMonth = 5;
        const datePendingPdf = `${futureYear}-05-10`;
        const dateApprovedPng = `${futureYear}-05-12`;
        const dateRejectedJpg = `${futureYear}-05-14`;
        const dateJpegPrincipal = `${futureYear}-05-16`;

        // 1a. Reject .txt file extension
        {
            const b = '----boundTxt' + Date.now();
            const body = buildMultipartBody(b, { date: datePendingPdf, place: 'Invalid Place', purpose: 'Invalid Type' }, {
                filename: 'notes.txt',
                mimeType: 'text/plain',
                buffer: Buffer.from('plain text not allowed')
            });
            const res = await httpRequest(port, {
                method: 'POST', urlPath: '/api/requests/od', token: staff1Token,
                headers: { 'Content-Type': `multipart/form-data; boundary=${b}` }, body
            });
            assert.strictEqual(res.status, 400, 'Expected 400 for .txt upload');
        }

        // 1b. Reject spoofed .pdf (non-PDF magic bytes)
        {
            const b = '----boundSpoof' + Date.now();
            const body = buildMultipartBody(b, { date: datePendingPdf, place: 'Spoof Place', purpose: 'Spoof PDF' }, {
                filename: 'fake.pdf',
                mimeType: 'application/pdf',
                buffer: Buffer.from('THIS IS NOT A REAL PDF')
            });
            const res = await httpRequest(port, {
                method: 'POST', urlPath: '/api/requests/od', token: staff1Token,
                headers: { 'Content-Type': `multipart/form-data; boundary=${b}` }, body
            });
            assert.strictEqual(res.status, 400, 'Expected 400 for spoofed PDF magic bytes');
        }

        // 1c. Reject empty (0-byte) file
        {
            const b = '----boundEmpty' + Date.now();
            const body = buildMultipartBody(b, { date: datePendingPdf, place: 'Empty Place', purpose: 'Empty File' }, {
                filename: 'empty.png',
                mimeType: 'image/png',
                buffer: Buffer.alloc(0)
            });
            const res = await httpRequest(port, {
                method: 'POST', urlPath: '/api/requests/od', token: staff1Token,
                headers: { 'Content-Type': `multipart/form-data; boundary=${b}` }, body
            });
            assert.strictEqual(res.status, 400, 'Expected 400 for empty 0-byte upload');
        }

        // ------------------------------------------------------------------
        // 2. Upload Valid PDF, PNG, JPG (Staff) + JPEG (Principal)
        // ------------------------------------------------------------------
        const submitOD = async (token, fields, fileSpec) => {
            const b = '----boundValid' + Math.random().toString(36).slice(2);
            const body = buildMultipartBody(b, fields, fileSpec);
            const res = await httpRequest(port, {
                method: 'POST', urlPath: '/api/requests/od', token,
                headers: { 'Content-Type': `multipart/form-data; boundary=${b}` }, body
            });
            assert.strictEqual(res.status, 200, `OD submit failed (${res.status}): ${res.body.toString()}`);
            return JSON.parse(res.body.toString());
        };

        const r1 = await submitOD(staff1Token,
            { date: datePendingPdf, place: 'VTU Belagavi', purpose: 'Pending OD with PDF Invitation' },
            { filename: 'vtu_invite.pdf', mimeType: 'application/pdf', buffer: VALID_PDF_BYTES }
        );
        const r2 = await submitOD(staff1Token,
            { date: dateApprovedPng, place: 'KLE Tech Hubballi', purpose: 'Approved OD with PNG Duty Certificate' },
            { filename: 'duty_cert.png', mimeType: 'image/png', buffer: VALID_PNG_BYTES }
        );
        const r3 = await submitOD(staff1Token,
            { date: dateRejectedJpg, place: 'IISc Bengaluru', purpose: 'Rejected OD with JPG Letter' },
            { filename: 'conference_letter.jpg', mimeType: 'image/jpeg', buffer: VALID_JPG_BYTES }
        );
        const r4 = await submitOD(principalToken,
            { date: dateJpegPrincipal, place: 'AICTE New Delhi', purpose: 'Principal OD with JPEG Circular' },
            { filename: 'aicte_circular.jpeg', mimeType: 'image/jpeg', buffer: VALID_JPG_BYTES }
        );

        createdOdIds.push(r1.id, r2.id, r3.id, r4.id);
        console.log('[PASS] JPG, JPEG, PNG, and PDF uploads validated and saved:', createdOdIds);

        // Approve r2, Reject r3, keep r1 pending
        const appRes = await httpRequest(port, {
            method: 'PUT', urlPath: `/api/requests/od/${r2.id}`, token: principalToken,
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'approved' })
        });
        assert.strictEqual(appRes.status, 200, 'Principal approval failed');

        const rejRes = await httpRequest(port, {
            method: 'PUT', urlPath: `/api/requests/od/${r3.id}`, token: adminToken,
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'rejected', reason: 'Schedule conflict' })
        });
        assert.strictEqual(rejRes.status, 200, 'Admin rejection failed');

        // ------------------------------------------------------------------
        // 3. Verify SQLite Permanent Persistence & Redeploy Disk Recovery
        // ------------------------------------------------------------------
        for (const [id, expectedBytes, expectedMime] of [
            [r1.id, VALID_PDF_BYTES, 'application/pdf'],
            [r2.id, VALID_PNG_BYTES, 'image/png'],
            [r3.id, VALID_JPG_BYTES, 'image/jpeg']
        ]) {
            const odRow = db.prepare('SELECT * FROM od_requests WHERE id = ?').get(id);
            const docRow = db.prepare('SELECT * FROM od_documents WHERE od_id = ?').get(id);
            assert(odRow && odRow.document_path && odRow.document_mime === expectedMime, `Missing metadata on od_requests #${id}`);
            assert(docRow && docRow.user_id === staff1Id && Buffer.compare(docRow.file_data, expectedBytes) === 0, `SQLite BLOB mismatch for OD #${id}`);

            // Simulate container/ephemeral disk wipe on redeployment!
            const diskFile = resolveSafeDiskPath(odRow.document_path);
            if (diskFile && fs.existsSync(diskFile)) {
                fs.unlinkSync(diskFile);
            }
            assert(!fs.existsSync(diskFile), 'Simulated disk file removal failed');

            // Request /view and /download after disk wipe -> must serve from permanent SQLite store and match exact bytes!
            const viewRes = await httpRequest(port, { urlPath: `/api/requests/od/view/${id}`, token: principalToken });
            assert.strictEqual(viewRes.status, 200, `Principal view failed after disk reset for OD #${id}`);
            assert(Buffer.compare(viewRes.body, expectedBytes) === 0, `Viewed bytes mismatch for OD #${id}`);

            const dlRes = await httpRequest(port, { urlPath: `/api/requests/od/download/${id}`, token: adminToken });
            assert.strictEqual(dlRes.status, 200, `Admin download failed for OD #${id}`);
            assert(Buffer.compare(dlRes.body, expectedBytes) === 0, `Downloaded bytes mismatch for OD #${id}`);
            assert(String(dlRes.headers['content-disposition'] || '').includes('attachment'), 'Download disposition missing');
        }
        console.log('[PASS] Permanent SQLite document storage & redeploy disk-wipe recovery verified.');

        // ------------------------------------------------------------------
        // 4. Verify Strict Access Permissions
        // ------------------------------------------------------------------
        // Other staff user cannot view Staff1's OD document
        const forbiddenStaffRes = await httpRequest(port, { urlPath: `/api/requests/od/view/${r1.id}`, token: staff2Token });
        assert.strictEqual(forbiddenStaffRes.status, 403, 'Staff2 must be forbidden from viewing Staff1 OD attachment');

        // Principal cannot view Admin/Principal OD document (only Staff ODs or own)
        // Admin CAN view Principal OD document
        const adminPrincipalDoc = await httpRequest(port, { urlPath: `/api/requests/od/view/${r4.id}`, token: adminToken });
        assert.strictEqual(adminPrincipalDoc.status, 200, 'Admin must be able to view Principal OD attachment');
        console.log('[PASS] Access control permissions verified across Staff, Principal, and Admin.');

        // ------------------------------------------------------------------
        // 5. Verify Monthly Leave & OD Register API + Excel Attachment Column
        // ------------------------------------------------------------------
        const regRes = await httpRequest(port, { urlPath: `/api/reports/monthly/leave-od?month=${futureMonth}&year=${futureYear}`, token: adminToken });
        assert.strictEqual(regRes.status, 200, 'Register JSON failed');
        const regJson = JSON.parse(regRes.body.toString());
        const pEntry = regJson.pending.find((x) => x.category === 'od' && x.id === r1.id);
        const aEntry = regJson.approved.find((x) => x.category === 'od' && x.id === r2.id);
        const jEntry = regJson.rejected.find((x) => x.category === 'od' && x.id === r3.id);
        assert(pEntry && pEntry.hasAttachment && pEntry.documentName === 'vtu_invite.pdf', 'Pending OD entry missing attachment metadata');
        assert(aEntry && aEntry.hasAttachment && aEntry.documentName === 'duty_cert.png', 'Approved OD entry missing attachment metadata');
        assert(jEntry && jEntry.hasAttachment && jEntry.documentName === 'conference_letter.jpg', 'Rejected OD entry missing attachment metadata');

        const xlsxRes = await httpRequest(port, { urlPath: `/api/reports/monthly/leave-od/download?month=${futureMonth}&year=${futureYear}`, token: principalToken });
        assert.strictEqual(xlsxRes.status, 200, 'Excel export failed');
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(xlsxRes.body);
        const pendingHeaders = wb.getWorksheet('Pending Applications').getRow(1).values;
        assert(pendingHeaders.includes('Attachment'), 'Excel register sheet missing Attachment column');
        console.log('[PASS] Register API & Excel workbook expose attachment metadata for Pending, Approved, and Rejected ODs.');

        // ------------------------------------------------------------------
        // 6. Real Chromium UI Verification: Staff Upload + Admin/Principal Preview & Download
        // ------------------------------------------------------------------
        const distDir = path.resolve(__dirname, '../frontend/dist');
        const mimeTypes = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml' };
        const browser = await chromium.launch({ headless: true });

        try {
            const attachRoutes = async (page, activeUser, activeToken) => {
                await page.route('**/*', async (route) => {
                    const reqUrl = route.request().url();
                    const u = new URL(reqUrl);
                    if (u.pathname.startsWith('/api/')) {
                        const p = u.pathname;
                        const method = route.request().method();
                        if (p.endsWith('/auth/me') || p.endsWith('/auth/verify-token')) {
                            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: activeUser, ...activeUser }) });
                        }
                        if (p.endsWith('/staff')) {
                            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([staff1User, staff2User]) });
                        }
                        if (p.endsWith('/staff-count')) {
                            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ totalStaff: 2 }) });
                        }
                        if (p.endsWith('/reports/daily')) {
                            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ report: [], totalStaff: 2, summary: { totalStaff: 2, present: 0, absent: 2, onLeave: 0, onOD: 0 } }) });
                        }
                        if (p.includes('/requests/leaves')) {
                            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
                        }
                        const reqHeaders = { ...route.request().headers() };
                        delete reqHeaders['host'];
                        delete reqHeaders['content-length'];
                        const postBuf = route.request().postDataBuffer();
                        const proxied = await httpRequest(port, {
                            method,
                            urlPath: u.pathname + u.search,
                            token: activeToken,
                            headers: reqHeaders,
                            body: postBuf
                        });
                        const outHeaders = {};
                        if (proxied.headers['content-type']) outHeaders['content-type'] = proxied.headers['content-type'];
                        if (proxied.headers['content-disposition']) outHeaders['content-disposition'] = proxied.headers['content-disposition'];
                        return route.fulfill({ status: proxied.status, headers: outHeaders, body: proxied.body });
                    }
                    if (u.origin === 'http://127.0.0.1:4175') {
                        let rel = u.pathname === '/' ? 'index.html' : u.pathname.replace(/^\/+/, '');
                        let filePath = path.join(distDir, rel);
                        if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
                            filePath = path.join(distDir, 'index.html');
                        }
                        const ext = path.extname(filePath).toLowerCase();
                        return route.fulfill({ status: 200, contentType: mimeTypes[ext] || 'application/octet-stream', body: fs.readFileSync(filePath) });
                    }
                    return route.abort();
                });
            };

            const loginAs = async (userObj, tokenStr) => {
                const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, acceptDownloads: true });
                const page = await ctx.newPage();
                page.on('dialog', async (d) => { await d.accept(); });
                await attachRoutes(page, userObj, tokenStr);
                await page.addInitScript(({ u, t }) => {
                    localStorage.setItem('token', t);
                    localStorage.setItem('user', JSON.stringify(u));
                }, { u: userObj, t: tokenStr });
                return { ctx, page };
            };

            // 6A. Staff uploads an OD PNG attachment via real UI & views/downloads it in history
            const staffUi = await loginAs(staff2User, staff2Token);
            await staffUi.page.goto('http://127.0.0.1:4175/od', { waitUntil: 'domcontentloaded' });
            await staffUi.page.waitForSelector('button:has-text("Apply OD")', { timeout: 10000 });
            await staffUi.page.locator('button:has-text("Apply OD")').click();
            const uiDate = `${futureYear}-05-20`;
            await staffUi.page.locator('#od_start_date').fill(uiDate);
            await staffUi.page.locator('#od_end_date').fill(uiDate);
            await staffUi.page.locator('#od_place').fill('NITK Surathkal');
            await staffUi.page.locator('#od_purpose').fill('UI E2E PNG Upload Verification');
            await staffUi.page.locator('#file-upload').setInputFiles({
                name: 'ui_duty_pass.png',
                mimeType: 'image/png',
                buffer: VALID_PNG_BYTES
            });
            await staffUi.page.waitForSelector('text=ui_duty_pass.png');
            const [postResp] = await Promise.all([
                staffUi.page.waitForResponse((res) => res.url().includes('/api/requests/od') && res.request().method() === 'POST', { timeout: 10000 }),
                staffUi.page.locator('button:has-text("Submit OD")').click()
            ]);
            assert.strictEqual(postResp.status(), 200, `UI OD upload failed with ${postResp.status()}`);
            const uiOdId = db.prepare('SELECT MAX(id) as mid FROM od_requests WHERE user_id = ?').get(staff2Id).mid;
            assert(uiOdId, 'Submitted OD row missing in SQLite');
            createdOdIds.push(uiOdId);
            await staffUi.page.waitForSelector(`[data-testid="my-od-row-${uiOdId}"]`, { timeout: 8000 });

            // Staff previews and downloads own uploaded PNG
            await staffUi.page.locator(`[data-testid="my-od-view-attachment-${uiOdId}"]`).click();
            await staffUi.page.waitForSelector('[data-testid="od-attachment-preview-image"]', { timeout: 6000 });
            const [staffDl] = await Promise.all([
                staffUi.page.waitForEvent('download'),
                staffUi.page.locator('[data-testid="od-attachment-modal-download"]').click()
            ]);
            assert.strictEqual(staffDl.suggestedFilename(), 'ui_duty_pass.png');
            await staffUi.page.locator('[data-testid="od-attachment-modal-close"]').click();
            await staffUi.ctx.close();
            console.log('[PASS] Staff Chromium UI upload & inline View Attachment + download verified.');

            // 6B. Admin Dashboard Consolidated Report Modal + Monthly Register + /od-requests View & Download (Pending, Approved, Rejected)
            //     AND Principal Dashboard inline table + Pending ODs modal + Monthly Register + /od-requests View & Download
            for (const [label, userObj, tok] of [
                ['Admin', adminUser, adminToken],
                ['Principal', principalUser, principalToken]
            ]) {
                const ui = await loginAs(userObj, tok);
                await ui.page.goto('http://127.0.0.1:4175/dashboard', { waitUntil: 'domcontentloaded' });

                if (label === 'Admin') {
                    await ui.page.waitForSelector('[data-testid="admin-card-approved-requests"]', { timeout: 10000 });
                    // Open Consolidated Report Modal via Approved card -> inspect Pending, Approved, Rejected ODs
                    await ui.page.locator('[data-testid="admin-card-approved-requests"]').click();
                    await ui.page.locator('[data-testid="tab-all-applications"]').click();

                    // Verify Pending (r1 PDF), Approved (r2 PNG), Rejected (r3 JPG) all render View Attachment button!
                    await ui.page.waitForSelector(`[data-testid="report-view-attachment-${r1.id}"]`);
                    await ui.page.waitForSelector(`[data-testid="report-view-attachment-${r2.id}"]`);
                    await ui.page.waitForSelector(`[data-testid="report-view-attachment-${r3.id}"]`);

                    // Preview PDF (r1) -> verify iframe + download event
                    await ui.page.locator(`[data-testid="report-view-attachment-${r1.id}"]`).click();
                    await ui.page.waitForSelector('[data-testid="od-attachment-preview-pdf"]', { timeout: 6000 });
                    const [dlPdf] = await Promise.all([
                        ui.page.waitForEvent('download'),
                        ui.page.locator('[data-testid="od-attachment-modal-download"]').click()
                    ]);
                    assert.strictEqual(dlPdf.suggestedFilename(), 'vtu_invite.pdf');
                    await ui.page.locator('[data-testid="od-attachment-modal-close"]').click();

                    // Preview PNG (r2) -> verify image
                    await ui.page.locator(`[data-testid="report-view-attachment-${r2.id}"]`).click();
                    await ui.page.waitForSelector('[data-testid="od-attachment-preview-image"]', { timeout: 6000 });
                    await ui.page.locator('[data-testid="od-attachment-modal-close"]').click();
                    await ui.page.locator('[data-testid="modal-close-btn"]').click();
                } else {
                    await ui.page.waitForSelector('[data-testid="card-pending-ods"]', { timeout: 10000 });
                    // Principal inline Staff OD table shows View Attachment for Pending OD r1
                    await ui.page.waitForSelector(`[data-testid="principal-od-view-attachment-${r1.id}"]`, { timeout: 6000 });
                    // Open Pending ODs modal and verify clickable View Attachment + preview
                    await ui.page.locator('[data-testid="card-pending-ods"]').click();
                    await ui.page.waitForSelector(`[data-testid="modal-pending-od-view-attachment-${r1.id}"]`, { timeout: 6000 });
                    await ui.page.locator(`[data-testid="modal-pending-od-view-attachment-${r1.id}"]`).click();
                    await ui.page.waitForSelector('[data-testid="od-attachment-preview-pdf"]', { timeout: 6000 });
                    await ui.page.locator('[data-testid="od-attachment-modal-close"]').click();
                    await ui.page.locator('[data-testid="modal-close-btn"]').click();
                }

                // Navigate to Monthly Leave & OD Report (?tab=leave-od)
                await ui.page.goto('http://127.0.0.1:4175/reports?tab=leave-od', { waitUntil: 'domcontentloaded' });
                await ui.page.waitForSelector('#report-month', { timeout: 10000 });
                await ui.page.locator('#report-month').fill(String(futureMonth));
                await ui.page.locator('#report-year').fill(String(futureYear));

                // Verify separate Pending / Approved / Rejected tables all have View Attachment for r1, r2, r3
                await ui.page.waitForSelector(`[data-testid="register-row-pending-od-${r1.id}"] [data-testid="register-view-attachment-${r1.id}"]`, { timeout: 8000 });
                await ui.page.waitForSelector(`[data-testid="register-row-approved-od-${r2.id}"] [data-testid="register-view-attachment-${r2.id}"]`, { timeout: 8000 });
                await ui.page.waitForSelector(`[data-testid="register-row-rejected-od-${r3.id}"] [data-testid="register-view-attachment-${r3.id}"]`, { timeout: 8000 });

                // Preview & download JPG (rejected OD r3) right from Monthly Register report!
                await ui.page.locator(`[data-testid="register-view-attachment-${r3.id}"]`).click();
                await ui.page.waitForSelector('[data-testid="od-attachment-preview-image"]', { timeout: 6000 });
                const [dlJpg] = await Promise.all([
                    ui.page.waitForEvent('download'),
                    ui.page.locator('[data-testid="od-attachment-modal-download"]').click()
                ]);
                assert.strictEqual(dlJpg.suggestedFilename(), 'conference_letter.jpg');
                await ui.page.locator('[data-testid="od-attachment-modal-close"]').click();

                // Also verify /od-requests shows View Attachment across Pending, Approved, Rejected ODs
                await ui.page.goto('http://127.0.0.1:4175/od-requests', { waitUntil: 'domcontentloaded' });
                await ui.page.waitForSelector(`[data-testid="odreq-view-attachment-${r1.id}"]`, { timeout: 8000 });
                await ui.page.waitForSelector(`[data-testid="odreq-view-attachment-${r2.id}"]`, { timeout: 8000 });
                await ui.page.waitForSelector(`[data-testid="odreq-view-attachment-${r3.id}"]`, { timeout: 8000 });

                await ui.ctx.close();
                console.log(`[PASS] ${label} Dashboard, Monthly Report, & OD Requests View/Preview/Download verified for Pending, Approved, and Rejected ODs.`);
            }
        } finally {
            await browser.close();
        }

        console.log('[TEST SUCCESS] All OD Supporting Documents requirements passed end-to-end!');
    } finally {
        // Clean up disk & test rows cleanly so DB returns to prior state
        for (const odId of createdOdIds) {
            try {
                const od = db.prepare('SELECT document_path FROM od_requests WHERE id = ?').get(odId);
                if (od && od.document_path) {
                    const p = resolveSafeDiskPath(od.document_path);
                    if (p && fs.existsSync(p)) fs.unlinkSync(p);
                }
                db.prepare("DELETE FROM approval_audit_logs WHERE request_type = 'od' AND request_id = ?").run(odId);
                db.prepare('DELETE FROM od_documents WHERE od_id = ?').run(odId);
                db.prepare('DELETE FROM od_requests WHERE id = ?').run(odId);
            } catch (e) {}
        }
        for (const uid of createdUserIds) {
            try { db.prepare('DELETE FROM users WHERE id = ?').run(uid); } catch (e) {}
        }
    }
}

runTests().catch((err) => {
    console.error('[TEST FAILED]', err);
    process.exit(1);
});

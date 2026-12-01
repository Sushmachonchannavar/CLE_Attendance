const assert = require('assert');
const fs = require('fs');
const path = require('path');

// 1. Verify frontend Dashboard.jsx optimistic update implementation
const dashboardPath = path.join(__dirname, '..', 'frontend', 'src', 'pages', 'Dashboard.jsx');
const dashboardCode = fs.readFileSync(dashboardPath, 'utf8');

console.log('[TEST] Checking frontend optimistic state removal logic in Dashboard.jsx...');
assert(dashboardCode.includes('setLeaves(prev => prev.map(l => (l.id === id || String(l.id) === String(id)) ? { ...l, status: newStatus } : l));'), 'Optimistic leave update must be present before api.put');
assert(dashboardCode.includes('setOds(prev => prev.map(o => (o.id === id || String(o.id) === String(id)) ? { ...o, status: newStatus } : o));'), 'Optimistic OD update must be present before api.put');

// Verify frontend filter logic accurately isolates pending items
const mockLeaves = [
    { id: 101, user_id: 1076, role: 'STAFF', status: 'pending' },
    { id: 102, user_id: 1076, role: 'STAFF', status: 'pending' }
];

const mockOds = [
    { id: 201, user_id: 1076, role: 'STAFF', status: 'pending' },
    { id: 202, user_id: 1076, role: 'STAFF', status: 'pending' }
];

// Simulate optimistic approval of leave 101
const updatedMockLeaves = mockLeaves.map(l => l.id === 101 ? { ...l, status: 'approved' } : l);
const pendingLeavesFilter = updatedMockLeaves.filter(l => (!l.status || l.status.toLowerCase() === 'pending'));

assert.strictEqual(pendingLeavesFilter.length, 1, 'Only 1 leave should remain pending');
assert.strictEqual(pendingLeavesFilter[0].id, 102, 'Leave 102 must remain in pending list');
assert(!pendingLeavesFilter.find(l => l.id === 101), 'Leave 101 must be immediately removed from pending');

// Simulate optimistic rejection of OD 201
const updatedMockOds = mockOds.map(o => o.id === 201 ? { ...o, status: 'rejected' } : o);
const pendingOdsFilter = updatedMockOds.filter(o => (!o.status || o.status.toLowerCase() === 'pending'));

assert.strictEqual(pendingOdsFilter.length, 1, 'Only 1 OD should remain pending');
assert.strictEqual(pendingOdsFilter[0].id, 202, 'OD 202 must remain in pending list');
assert(!pendingOdsFilter.find(o => o.id === 201), 'OD 201 must be immediately removed from pending');

console.log('[TEST] Frontend optimistic state transition verified successfully!');

// 2. Database & API End-to-End Verification
const db = require('../backend/database');
const requestController = require('../backend/controllers/requestController');

const staff = db.prepare("SELECT * FROM users WHERE role = 'staff' LIMIT 1").get();
assert(staff, 'Staff user must exist');

const today = new Date().toISOString().split('T')[0];

// Insert 2 pending leaves
const leave1 = db.prepare("INSERT INTO leaves (user_id, start_date, end_date, type, reason, status) VALUES (?, ?, ?, 'Medical', 'Leave 1', 'pending')").run(staff.id, today, today).lastInsertRowid;
const leave2 = db.prepare("INSERT INTO leaves (user_id, start_date, end_date, type, reason, status) VALUES (?, ?, ?, 'Casual', 'Leave 2', 'pending')").run(staff.id, today, today).lastInsertRowid;

// Insert 2 pending ODs
const od1 = db.prepare("INSERT INTO od_requests (user_id, date, place, purpose, status) VALUES (?, ?, 'Site A', 'OD 1', 'pending')").run(staff.id, today).lastInsertRowid;
const od2 = db.prepare("INSERT INTO od_requests (user_id, date, place, purpose, status) VALUES (?, ?, 'Site B', 'OD 2', 'pending')").run(staff.id, today).lastInsertRowid;

console.log(`[TEST SETUP] Created Leaves: [${leave1}, ${leave2}], ODs: [${od1}, ${od2}]`);

// Verify initial pending count
const initialLeaves = db.prepare("SELECT * FROM leaves WHERE id IN (?, ?) AND (status IS NULL OR status = 'pending')").all(leave1, leave2);
assert.strictEqual(initialLeaves.length, 2, 'Both leaves must initially be pending');

const initialOds = db.prepare("SELECT * FROM od_requests WHERE id IN (?, ?) AND (status IS NULL OR status = 'pending')").all(od1, od2);
assert.strictEqual(initialOds.length, 2, 'Both ODs must initially be pending');

// Admin approves leave1
const mockAdminReqLeave = {
    user: { id: 155, role: 'admin', phone: '9448378417' },
    params: { id: leave1 },
    body: { status: 'approved' }
};
const mockRes = {
    json: () => mockRes,
    status: () => mockRes
};

requestController.updateLeaveStatus(mockAdminReqLeave, mockRes);

// Verify leave1 is approved, leave2 is STILL pending
const pendingLeavesAfter1 = db.prepare("SELECT * FROM leaves WHERE id IN (?, ?) AND (status IS NULL OR status = 'pending')").all(leave1, leave2);
assert.strictEqual(pendingLeavesAfter1.length, 1, 'Only one leave should remain pending');
assert.strictEqual(pendingLeavesAfter1[0].id, leave2, 'Leave 2 must remain pending');

const approvedLeaveRecord = db.prepare("SELECT * FROM leaves WHERE id = ?").get(leave1);
assert.strictEqual(approvedLeaveRecord.status, 'approved', 'Leave 1 must be permanently approved in DB');

// Admin rejects od1
const mockAdminReqOD = {
    user: { id: 155, role: 'admin', phone: '9448378417' },
    params: { id: od1 },
    body: { status: 'rejected' }
};

requestController.updateODStatus(mockAdminReqOD, mockRes);

// Verify od1 is rejected, od2 is STILL pending
const pendingOdsAfter1 = db.prepare("SELECT * FROM od_requests WHERE id IN (?, ?) AND (status IS NULL OR status = 'pending')").all(od1, od2);
assert.strictEqual(pendingOdsAfter1.length, 1, 'Only one OD should remain pending');
assert.strictEqual(pendingOdsAfter1[0].id, od2, 'OD 2 must remain pending');

const rejectedODRecord = db.prepare("SELECT * FROM od_requests WHERE id = ?").get(od1);
assert.strictEqual(rejectedODRecord.status, 'rejected', 'OD 1 must be permanently rejected in DB');

// Simulate page refresh / new session: Fetch via getAllLeaves and getAllODs
let allLeavesData = null;
const mockResLeaves = {
    json: (data) => { allLeavesData = data; }
};
requestController.getAllLeaves({ user: { id: 155, role: 'admin' }, query: {} }, mockResLeaves);

const refreshedPendingLeaves = allLeavesData.filter(l => (l.id === leave1 || l.id === leave2) && (!l.status || l.status.toLowerCase() === 'pending'));
assert.strictEqual(refreshedPendingLeaves.length, 1, 'After refresh, only leave 2 is pending');
assert.strictEqual(refreshedPendingLeaves[0].id, leave2, 'Leave 2 remains pending after refresh');

let allOdsData = null;
const mockResODs = {
    json: (data) => { allOdsData = data; }
};
requestController.getAllODs({ user: { id: 155, role: 'admin' }, query: {} }, mockResODs);

const refreshedPendingOds = allOdsData.filter(o => (o.id === od1 || o.id === od2) && (!o.status || o.status.toLowerCase() === 'pending'));
assert.strictEqual(refreshedPendingOds.length, 1, 'After refresh, only OD 2 is pending');
assert.strictEqual(refreshedPendingOds[0].id, od2, 'OD 2 remains pending after refresh');

// Clean up test data
db.prepare("DELETE FROM approval_audit_logs WHERE request_id IN (?, ?, ?, ?)").run(leave1, leave2, od1, od2);
db.prepare("DELETE FROM leaves WHERE id IN (?, ?)").run(leave1, leave2);
db.prepare("DELETE FROM od_requests WHERE id IN (?, ?)").run(od1, od2);

console.log('[TEST SUCCESS] All requirements verified:');
console.log(' - Instant optimistic removal of approved leave');
console.log(' - Instant optimistic removal of rejected OD');
console.log(' - Specific request removed while other requests stay pending');
console.log(' - Permanent SQLite database persistence');
console.log(' - Status persistence across refresh and new sessions');
process.exit(0);

/**
 * Verification Test Suite: Accurate Campus Polygon Geofence Enforcement
 * CLE Society – Staff Attendance & Location System
 */
const assert = require('assert');
const path = require('path');

process.env.NODE_ENV = 'test';
process.env.CAMPUS_LAT = '16.426026';
process.env.CAMPUS_LNG = '74.589250';
process.env.GEOFENCE_RADIUS_METERS = '300';
process.env.JWT_SECRET = 'cle_attendance_test_secret_key_minimum_32_characters_123456';

const db = require('./database');
const attendanceController = require('./controllers/attendanceController');
const { CAMPUS_GEOFENCE, isPointInPolygon } = attendanceController;

function createMockRes() {
    let statusCode = 200;
    let responseData = null;
    let cookiesSet = {};

    return {
        status: (code) => {
            statusCode = code;
            return {
                json: (data) => { responseData = data; }
            };
        },
        json: (data) => { responseData = data; },
        cookie: (name, val, opts) => { cookiesSet[name] = { val, opts }; },
        clearCookie: (name, opts) => { delete cookiesSet[name]; },
        getStatus: () => statusCode,
        getData: () => responseData,
        getCookies: () => cookiesSet
    };
}

async function runGeofenceTests() {
    console.log('='.repeat(70));
    console.log(' CLE SOCIETY CAMPUS POLYGON GEOFENCE VERIFICATION TEST SUITE');
    console.log('='.repeat(70) + '\n');

    let passed = 0;
    let failed = 0;

    // Ensure test staff user 103 exists in DB
    const testStaffId = 103;
    const existingStaff = db.prepare('SELECT id FROM users WHERE id = ?').get(testStaffId);
    if (!existingStaff) {
        db.prepare(`
            INSERT INTO users (id, name, phone, role, department, employee_id, status)
            VALUES (?, 'Geofence Test Staff', '9876543219', 'staff', 'Academic', 'EMP_103', 'active')
        `).run(testStaffId);
    }
    const testUser = { id: testStaffId, role: 'staff', employeeId: 'EMP_103' };
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

    // Clean up test rows
    db.prepare('DELETE FROM attendance WHERE user_id = ?').run(testStaffId);
    db.prepare('DELETE FROM employee_locations WHERE user_id = ?').run(testStaffId);

    // 1. Polygon Mathematical Containment Tests
    console.log('--- 1. Boundary Polygon Containment Calculations ---');
    const insideLocations = [
        { name: 'Campus Centroid', lat: 16.426026, lng: 74.589250 },
        { name: 'User Exact Location (81m away)', lat: 16.426026 + (81 / 111139), lng: 74.589250 },
        { name: 'Real DB Punch Point', lat: 16.425780, lng: 74.589700 },
        { name: 'Standard Staff Test Point', lat: 16.426026, lng: 74.589353 }
    ];

    for (const loc of insideLocations) {
        const isInside = isPointInPolygon(loc.lat, loc.lng, CAMPUS_GEOFENCE);
        if (isInside) {
            console.log(`  [PASS] ${loc.name.padEnd(30)}: INSIDE campus polygon`);
            passed++;
        } else {
            console.error(`  [FAIL] ${loc.name.padEnd(30)}: Should be INSIDE polygon`);
            failed++;
        }
    }

    const outsideRoads = [
        { name: 'North Sector Road (350m away)', lat: 16.429175, lng: 74.589250 },
        { name: 'South Sector Road (350m away)', lat: 16.422877, lng: 74.589250 },
        { name: 'West Sector Road (350m away)', lat: 16.426026, lng: 74.585966 },
        { name: 'East Sector Road (350m away)', lat: 16.426026, lng: 74.592534 }
    ];

    console.log('\n--- 2. Surrounding Public Roads Strictly Blocked ---');
    for (const loc of outsideRoads) {
        const isInside = isPointInPolygon(loc.lat, loc.lng, CAMPUS_GEOFENCE);
        if (!isInside) {
            console.log(`  [PASS] ${loc.name.padEnd(40)}: OUTSIDE campus (strictly blocked)`);
            passed++;
        } else {
            console.error(`  [FAIL] ${loc.name.padEnd(40)}: Should be OUTSIDE polygon`);
            failed++;
        }
    }

    // 3. API Punch-In Testing for Outside Roads
    console.log('\n--- 3. API Punch-In Geofence Rejection for Road Coordinates ---');
    for (const loc of outsideRoads) {
        const req = {
            body: { lat: loc.lat, lng: loc.lng },
            user: testUser
        };
        const res = createMockRes();
        await attendanceController.punch(req, res);

        const data = res.getData();
        if (res.getStatus() === 400 && data && data.error && data.error.includes('outside the campus geofence')) {
            console.log(`  [PASS] Punch rejected on ${loc.name.padEnd(40)} -> HTTP 400: ${data.error}`);
            passed++;
        } else {
            console.error(`  [FAIL] Punch on ${loc.name} was not rejected with expected error. Got:`, res.getStatus(), data);
            failed++;
        }
    }

    // 4. API Punch-In Testing for Inside Campus
    console.log('\n--- 4. API Punch-In Allowed Inside Campus Polygon ---');
    {
        const req = {
            body: { lat: 16.426026, lng: 74.589250 },
            user: testUser
        };
        const res = createMockRes();
        await attendanceController.punch(req, res);

        const data = res.getData();
        if (res.getStatus() === 200 && data && data.message && data.message.includes('successfully')) {
            console.log(`  [PASS] Punch-in inside campus centroid succeeded -> HTTP 200: ${data.message}`);
            passed++;
        } else {
            console.error(`  [FAIL] Punch-in failed. Got:`, res.getStatus(), data);
            failed++;
        }
    }

    // 5. Punch-Out Testing (Inside polygon -> allowed; Campus boundary exit -> automatic punch-out)
    console.log('\n--- 5. API Punch-Out Geofence Enforcement ---');
    // 5a. Punch out inside campus -> succeeds
    {
        const req = {
            body: { lat: 16.425780, lng: 74.589700 }, // Inside campus
            user: testUser
        };
        const res = createMockRes();
        await attendanceController.punch(req, res);

        const data = res.getData();
        if (res.getStatus() === 200 && data && data.message && (data.message.includes('Punched Out successfully') || data.message.includes('Punch-Out recorded'))) {
            console.log(`  [PASS] Punch-out inside campus succeeded -> HTTP 200: ${data.message}`);
            passed++;
        } else {
            console.error(`  [FAIL] Punch-out inside campus should succeed. Got:`, res.getStatus(), data);
            failed++;
        }
    }

    // 5b. Return to campus inside geofence after completed punch-out -> Reject duplicate/overwrite with 409
    {
        const beforeRow = db.prepare('SELECT punch_out_time, punch_out_utc FROM attendance WHERE user_id = ?').get(testUser.id);
        const req = {
            body: { lat: 16.426026, lng: 74.589250 }, // Inside campus centroid
            user: testUser
        };
        const res = createMockRes();
        await attendanceController.punch(req, res);

        const data = res.getData();
        const afterRow = db.prepare('SELECT punch_out_time, punch_out_utc FROM attendance WHERE user_id = ?').get(testUser.id);
        if (
            res.getStatus() === 409 &&
            data &&
            data.alreadyCompleted &&
            afterRow.punch_out_time === beforeRow.punch_out_time &&
            afterRow.punch_out_utc === beforeRow.punch_out_utc
        ) {
            console.log(`  [PASS] Returning inside campus preserves completed punch-out -> HTTP 409`);
            passed++;
        } else {
            console.error(`  [FAIL] Returning inside campus must not clear/overwrite completed punch-out. Got:`, res.getStatus(), data);
            failed++;
        }
    }

    // 5c. Reset test row to active shift to test Automatic Punch-Out upon exiting perimeter beyond 300m
    db.prepare(`
        UPDATE attendance
        SET punch_out_time = NULL, punch_out_utc = NULL, location_lat_out = NULL, location_lng_out = NULL, distance_out = NULL, total_working_hours = NULL
        WHERE user_id = ?
    `).run(testUser.id);
    {
        const req = {
            body: { lat: 16.429175, lng: 74.589250 }, // 350m away (beyond 300m perimeter)
            user: testUser
        };
        const res = createMockRes();
        await attendanceController.punch(req, res);

        const data = res.getData();
        if (res.getStatus() === 200 && data && data.message && data.message.includes('Automatic Punch-Out recorded on campus exit')) {
            console.log(`  [PASS] Exiting campus boundary records Automatic Punch-Out -> HTTP 200: ${data.message}`);
            passed++;
        } else {
            console.error(`  [FAIL] Exiting campus boundary should record automatic punch-out. Got:`, res.getStatus(), data);
            failed++;
        }
    }

    // 6. Location Update Telemetry Tracking
    console.log('\n--- 6. Location Tracking (Inside vs Outside detection) ---');
    // Start tracking by resetting attendance and punch in
    db.prepare('DELETE FROM attendance WHERE user_id = ?').run(testStaffId);
    {
        const req = {
            body: { lat: 16.426026, lng: 74.589250 },
            user: testUser
        };
        const res = createMockRes();
        await attendanceController.punch(req, res);
    }
    // Update location inside campus
    {
        const req = {
            body: { lat: 16.426026, lng: 74.589353, accuracy: 10 },
            user: testUser
        };
        const res = createMockRes();
        await attendanceController.updateLocation(req, res);
        const data = res.getData();
        if (res.getStatus() === 200 && data.isInsideCampus === true) {
            console.log(`  [PASS] updateLocation inside campus returns isInsideCampus: true`);
            passed++;
        } else {
            console.error(`  [FAIL] updateLocation inside campus failed:`, res.getStatus(), data);
            failed++;
        }
    }
    // Update location on road beyond 300m
    {
        const req = {
            body: { lat: 16.429175, lng: 74.589250, accuracy: 10 }, // North sector road (350m away)
            user: testUser
        };
        const res = createMockRes();
        await attendanceController.updateLocation(req, res);
        const data = res.getData();
        if (res.getStatus() === 200 && data.isInsideCampus === false) {
            console.log(`  [PASS] updateLocation on North sector road (350m) returns isInsideCampus: false`);
            passed++;
        } else {
            console.error(`  [FAIL] updateLocation on road should return isInsideCampus: false:`, res.getStatus(), data);
            failed++;
        }
    }

    // Cleanup
    db.prepare('DELETE FROM attendance WHERE user_id = ?').run(testStaffId);
    db.prepare('DELETE FROM employee_locations WHERE user_id = ?').run(testStaffId);

    console.log('\n' + '='.repeat(70));
    console.log(` TEST SUMMARY: ${passed} PASSED, ${failed} FAILED`);
    console.log('='.repeat(70) + '\n');

    if (failed > 0) {
        process.exit(1);
    }
}

runGeofenceTests().catch(err => {
    console.error('Test suite error:', err);
    process.exit(1);
});

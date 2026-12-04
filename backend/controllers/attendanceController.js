const db = require('../database');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { sendAttendanceOTP, maskPhone } = require('../utils/sms');
const { getAuthCookieOptions } = require('../utils/cookies');
const { isDemoLogin, handleDemoSendOtp, verifyDemoOtp } = require('../utils/demoAuth');

// Permanent Principal / HOI constant phone number (real SMS OTP only, no demo bypass)
const PRINCIPAL_CONSTANT_PHONE = (process.env.PRINCIPAL_PHONE || '7411666177').replace(/\D/g, '').slice(-10);

// Campus Geofence (Configurable via env; Centroid default Lat: 16.426026, Lng: 74.589250, Radius: 300m)
const DEFAULT_LAT = 16.426026;
const DEFAULT_LNG = 74.589250;
const DEFAULT_RADIUS = 300;

const CAMPUS_LAT = (process.env.CAMPUS_LAT && Number.isFinite(parseFloat(process.env.CAMPUS_LAT))) 
    ? parseFloat(process.env.CAMPUS_LAT) 
    : DEFAULT_LAT;
const CAMPUS_LNG = (process.env.CAMPUS_LNG && Number.isFinite(parseFloat(process.env.CAMPUS_LNG))) 
    ? parseFloat(process.env.CAMPUS_LNG) 
    : DEFAULT_LNG;
const GEOFENCE_RADIUS_METERS = (process.env.GEOFENCE_RADIUS_METERS && Number.isFinite(parseInt(process.env.GEOFENCE_RADIUS_METERS, 10))) 
    ? parseInt(process.env.GEOFENCE_RADIUS_METERS, 10) 
    : DEFAULT_RADIUS;

const GEOFENCE_SCALE = GEOFENCE_RADIUS_METERS / 600;

const CAMPUS_GEOFENCE = [
    { lat: CAMPUS_LAT + 0.005396 * GEOFENCE_SCALE, lng: CAMPUS_LNG + 0.000000 * GEOFENCE_SCALE }, // North (~300m)
    { lat: CAMPUS_LAT + 0.004673 * GEOFENCE_SCALE, lng: CAMPUS_LNG + 0.002813 * GEOFENCE_SCALE }, // North-Northeast (~300m)
    { lat: CAMPUS_LAT + 0.002698 * GEOFENCE_SCALE, lng: CAMPUS_LNG + 0.004872 * GEOFENCE_SCALE }, // East-Northeast (~300m)
    { lat: CAMPUS_LAT + 0.000000 * GEOFENCE_SCALE, lng: CAMPUS_LNG + 0.005626 * GEOFENCE_SCALE }, // East (~300m)
    { lat: CAMPUS_LAT - 0.002698 * GEOFENCE_SCALE, lng: CAMPUS_LNG + 0.004872 * GEOFENCE_SCALE }, // East-Southeast (~300m)
    { lat: CAMPUS_LAT - 0.004673 * GEOFENCE_SCALE, lng: CAMPUS_LNG + 0.002813 * GEOFENCE_SCALE }, // South-Southeast (~300m)
    { lat: CAMPUS_LAT - 0.005396 * GEOFENCE_SCALE, lng: CAMPUS_LNG + 0.000000 * GEOFENCE_SCALE }, // South (~300m)
    { lat: CAMPUS_LAT - 0.004673 * GEOFENCE_SCALE, lng: CAMPUS_LNG - 0.002813 * GEOFENCE_SCALE }, // South-Southwest (~300m)
    { lat: CAMPUS_LAT - 0.002698 * GEOFENCE_SCALE, lng: CAMPUS_LNG - 0.004872 * GEOFENCE_SCALE }, // West-Southwest (~300m)
    { lat: CAMPUS_LAT + 0.000000 * GEOFENCE_SCALE, lng: CAMPUS_LNG - 0.005626 * GEOFENCE_SCALE }, // West (~300m)
    { lat: CAMPUS_LAT + 0.002698 * GEOFENCE_SCALE, lng: CAMPUS_LNG - 0.004872 * GEOFENCE_SCALE }, // West-Northwest (~300m)
    { lat: CAMPUS_LAT + 0.004673 * GEOFENCE_SCALE, lng: CAMPUS_LNG - 0.002813 * GEOFENCE_SCALE }  // North-Northwest (~300m)
];

function isPointInPolygon(lat, lng, polygon) {
    if (!Array.isArray(polygon) || polygon.length < 3) return false;
    let x = lat, y = lng;
    let inside = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        let xi = polygon[i].lat, yi = polygon[i].lng;
        let xj = polygon[j].lat, yj = polygon[j].lng;
        
        let intersect = ((yi > y) !== (yj > y))
            && (x < (xj - xi) * (y - yi) / (yj - yi) + xi);
        if (intersect) inside = !inside;
    }
    return inside;
}

exports.GEOFENCE_RADIUS_METERS = GEOFENCE_RADIUS_METERS;
exports.CAMPUS_LAT = CAMPUS_LAT;
exports.CAMPUS_LNG = CAMPUS_LNG;
exports.CAMPUS_GEOFENCE = CAMPUS_GEOFENCE;
exports.isPointInPolygon = isPointInPolygon;

function getDistanceFromLatLonInMeters(lat1, lon1, lat2, lon2) {
    var R = 6371; // Radius of the earth in km
    var dLat = deg2rad(lat2 - lat1);
    var dLon = deg2rad(lon2 - lon1);
    var a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(deg2rad(lat1)) * Math.cos(deg2rad(lat2)) *
        Math.sin(dLon / 2) * Math.sin(dLon / 2);
    var c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    var d = R * c * 1000; // Distance in meters
    return d;
}

function deg2rad(deg) {
    return deg * (Math.PI / 180);
}

/**
 * Checks if an identifier (phone, employee ID) is currently locked out
 */
function checkLockout(identifier) {
    if (!identifier) return null;
    try {
        return db.prepare(`
            SELECT locked_until, reason 
            FROM auth_lockouts 
            WHERE identifier = ? AND locked_until > datetime('now')
            ORDER BY locked_until DESC 
            LIMIT 1
        `).get(identifier) || null;
    } catch (e) {
        return null;
    }
}

function getKolkataDate(date = new Date()) {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(date);
}

function getKolkataTimeString(date = new Date()) {
    return date.toLocaleTimeString('en-US', {
        timeZone: 'Asia/Kolkata',
        hour12: true
    });
}

function getKolkataHourAndMinute(date = new Date()) {
    const hour = parseInt(new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Kolkata',
        hour: 'numeric',
        hourCycle: 'h23'
    }).format(date), 10);
    const minute = parseInt(new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Kolkata',
        minute: 'numeric'
    }).format(date), 10);
    return { hour, minute };
}

const DUTY_START_HOUR = 9;   // 9:00 AM
const LATE_THRESHOLD_MINUTE = 20; // 9:20 AM

exports.punch = (req, res) => {
    const { lat, lng } = req.body;
    const userId = req.user.id;
    const now = new Date();
    const today = getKolkataDate(now);
    const timeString = getKolkataTimeString(now);
    const utcString = now.toISOString();

    if (lat === undefined || lng === undefined || lat === null || lng === null || lat === '' || lng === '') {
        return res.status(400).json({ error: 'Location required for attendance tracking' });
    }

    const latitude = typeof lat === 'number' ? lat : parseFloat(lat);
    const longitude = typeof lng === 'number' ? lng : parseFloat(lng);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
        return res.status(400).json({ error: 'Invalid coordinates provided. Latitude must be between -90 and 90, and longitude between -180 and 180 degrees.' });
    }

    // Check if already exist for today
    let record = db.prepare('SELECT * FROM attendance WHERE user_id = ? AND date = ?').get(userId, today);

    // Check Geofence
    const distance = getDistanceFromLatLonInMeters(latitude, longitude, CAMPUS_LAT, CAMPUS_LNG);
    const isInside = isPointInPolygon(latitude, longitude, CAMPUS_GEOFENCE) || Math.round(distance) <= GEOFENCE_RADIUS_METERS;

    // Case 1: User has already completed punch-out today
    if (record && record.punch_out_time) {
        // If staff returns to campus (isInside === true), allow another punch-in according to attendance rules!
        if (isInside) {
            db.prepare(`
                UPDATE attendance 
                SET punch_out_time = NULL, punch_out_utc = NULL, location_lat_out = NULL, location_lng_out = NULL, distance_out = NULL 
                WHERE id = ?
            `).run(record.id);

            db.prepare(`
                UPDATE employee_locations 
                SET is_tracking = 1, is_inside_campus = 1, latitude = ?, longitude = ?, timestamp = ? 
                WHERE user_id = ?
            `).run(latitude, longitude, utcString, userId);

            const updatedRecord = db.prepare('SELECT * FROM attendance WHERE id = ?').get(record.id);
            if (typeof db.checkpoint === 'function') db.checkpoint();
            console.log(`[PUNCH-IN RESUME] User ${userId} returned inside campus and resumed duty.`);
            return res.json({
                message: 'Punched In successfully (Resumed Duty)',
                time: timeString,
                utcTime: utcString,
                isResumed: true,
                record: updatedRecord
            });
        } else {
            return res.status(400).json({
                error: `You are outside the campus geofence. Distance: ${Math.round(distance)}m.`,
                distance: Math.round(distance)
            });
        }
    }

    // Case 2: User is currently punched in -> Performing Punch-Out!
    if (record) {
        // Punch-Out can occur inside or upon exiting the campus boundary (automatic GPS boundary exit or manual)
        const distanceOut = distance;
        db.prepare(`
            UPDATE attendance 
            SET punch_out_time = ?, punch_out_utc = ?, location_lat_out = ?, location_lng_out = ?, distance_out = ? 
            WHERE id = ?
        `).run(timeString, utcString, latitude, longitude, distanceOut, record.id);
        
        // Stop location tracking
        db.prepare(`
            UPDATE employee_locations 
            SET is_tracking = 0, is_inside_campus = ?, latitude = ?, longitude = ?, timestamp = ? 
            WHERE user_id = ?
        `).run(isInside ? 1 : 0, latitude, longitude, utcString, userId);

        const updatedRecord = db.prepare('SELECT * FROM attendance WHERE id = ?').get(record.id);
        if (typeof db.checkpoint === 'function') db.checkpoint();
        const isAuto = req.body.isAutoExit || !isInside;
        console.log(`[PUNCH-OUT SUCCESS] User ${userId} punched out ${isAuto ? '(Automatic GPS Exit)' : '(Manual)'}.`);

        return res.json({
            message: isAuto ? 'Automatic Punch-Out recorded on campus exit' : 'Punched Out successfully',
            time: timeString,
            utcTime: utcString,
            record: updatedRecord
        });
    }

    // Case 3: Initial Punch In -> Strictly requires staff member to be inside assigned campus geofence
    if (!isInside) {
        console.log(`Punch-in rejected for user ${userId}: Outside geofence (${Math.round(distance)}m away)`);
        return res.status(400).json({
            error: `You are outside the campus geofence. Distance: ${Math.round(distance)}m.`,
            distance: Math.round(distance)
        });
    }

    // Initial Punch In
    const { hour, minute } = getKolkataHourAndMinute(now);
    const isLate = (hour > DUTY_START_HOUR || (hour === DUTY_START_HOUR && minute > LATE_THRESHOLD_MINUTE)) ? 1 : 0;
    const roleVal = (req.user.role === 'hoi' || req.user.role === 'principal') ? 'PRINCIPAL' : 'STAFF';
    const statusVal = isLate ? 'late' : 'present';

    try {
        db.prepare(`
            INSERT INTO attendance (user_id, date, punch_in_time, punch_in_utc, location_lat, location_lng, is_late, role, distance, status) 
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(userId, today, timeString, utcString, latitude, longitude, isLate, roleVal, distance, statusVal);
    } catch (err) {
        if (err.code === 'SQLITE_CONSTRAINT_UNIQUE' || (err.message && err.message.includes('UNIQUE constraint failed'))) {
            return res.status(400).json({ error: 'Already punched in for today.' });
        }
        throw err;
    }

    // Seed location tracking as active
    db.prepare(`
        INSERT INTO employee_locations (user_id, latitude, longitude, accuracy, timestamp, is_inside_campus, is_tracking)
        VALUES (?, ?, ?, ?, ?, ?, 1)
        ON CONFLICT(user_id) DO UPDATE SET
            latitude = excluded.latitude,
            longitude = excluded.longitude,
            accuracy = excluded.accuracy,
            timestamp = excluded.timestamp,
            is_inside_campus = excluded.is_inside_campus,
            is_tracking = 1
    `).run(userId, latitude, longitude, null, utcString, 1);

    const newRecord = db.prepare('SELECT * FROM attendance WHERE user_id = ? AND date = ?').get(userId, today);
    if (typeof db.checkpoint === 'function') db.checkpoint();

    return res.json({
        message: `Punched In successfully ${isLate ? '(Late)' : '(On Time)'}`,
        time: timeString,
        utcTime: utcString,
        isLate: !!isLate,
        record: newRecord
    });
};

exports.getHistory = (req, res) => {
    const userId = req.user.id;
    const history = db.prepare('SELECT * FROM attendance WHERE user_id = ? ORDER BY date DESC LIMIT 30').all(userId);
    res.json(history);
};

exports.getStatus = (req, res) => {
    const userId = req.user.id;
    const today = getKolkataDate();
    const record = db.prepare('SELECT * FROM attendance WHERE user_id = ? AND date = ?').get(userId, today);
    res.json({ punchedIn: !!record, punchedOut: !!(record && record.punch_out_time), record });
};

exports.sendOTP = async (req, res) => {
    try {
        const { employeeId, phone, role } = req.body;
        
        // 1. Input Validation
        if ((!employeeId || typeof employeeId !== 'string' || employeeId.trim() === '') &&
            (!phone || typeof phone !== 'string' || phone.trim() === '')) {
            return res.status(400).json({ error: 'Mobile number or Employee ID is required.' });
        }
        
        let user;
        if (phone && phone.trim() !== '') {
            const rawPhone = phone.trim();
            const digits = rawPhone.replace(/\D/g, '');
            const tenDigits = digits.length >= 10 ? digits.slice(-10) : digits;
            const withPlus91 = '+91' + tenDigits;
            const with91 = '91' + tenDigits;
            const withZero = '0' + tenDigits;
            user = db.prepare(`
                SELECT * FROM users 
                WHERE phone IN (?, ?, ?, ?, ?) 
                   OR phone LIKE ?
            `).get(rawPhone, tenDigits, withPlus91, with91, withZero, `%${tenDigits}`);
        } else {
            const cleanEmpId = employeeId.trim();
            user = db.prepare("SELECT * FROM users WHERE employee_id = ?").get(cleanEmpId);
        }

        if (!user) {
            console.warn('[OTP FAILED] User not found:', { phone: maskPhone(phone), empId: employeeId });
            return res.status(404).json({ error: 'User not found. Please register first.' });
        }

        if (user.status !== 'active' && user.status !== 'approved') {
            return res.status(403).json({ error: 'Your account is inactive. Please contact the administrator.' });
        }

        // Validate user role matches the selected role
        if (role) {
            const dbRole = user.role?.toLowerCase();
            const targetRole = role.toLowerCase();
            const rolesMatch = dbRole === targetRole || 
                               ((dbRole === 'hoi' || dbRole === 'principal') && 
                                (targetRole === 'hoi' || targetRole === 'principal'));
            if (!rolesMatch) {
                const displayRole = targetRole === 'hoi' || targetRole === 'principal' ? 'Principal' : targetRole.charAt(0).toUpperCase() + targetRole.slice(1);
                console.warn('[OTP FAILED] Role mismatch for user:', { phone: maskPhone(phone), dbRole, targetRole });
                return res.status(403).json({ error: `User is not registered as ${displayRole}.` });
            }
        }

        const activePhone = user.phone;
        const activeEmpId = user.employee_id || `EMP-${activePhone}`;

        if (!activePhone) {
            console.error(`[OTP FAILED] User ${activeEmpId} does not have a registered mobile number.`);
            return res.status(400).json({ error: 'User does not have a registered mobile number.' });
        }

        // Strictly enforce Principal / HOI access: only the permanent registered Principal number is accepted
        const activeTenDigits = String(activePhone).replace(/\D/g, '').slice(-10);
        const isPrincipalUser = (role && ['hoi', 'principal'].includes(role.toLowerCase())) || (user.role && ['hoi', 'principal'].includes(user.role.toLowerCase()));
        if (isPrincipalUser && activeTenDigits !== PRINCIPAL_CONSTANT_PHONE) {
            console.warn('[OTP FAILED] Unauthorized principal access attempt:', { phone: maskPhone(activePhone), role });
            return res.status(403).json({ error: 'This mobile number is not authorized for Principal access.' });
        }

        // 2. Lockout check
        const lockout = checkLockout(activeEmpId) || checkLockout(activePhone);
        if (lockout) {
            const lockTime = new Date(lockout.locked_until).toLocaleTimeString();
            console.warn(`[OTP FAILED] Account locked: ${activeEmpId} until ${lockout.locked_until}`);
            return res.status(423).json({
                error: `Account is temporarily locked due to multiple failed verification attempts. Locked until: ${lockTime}`
            });
        }

        // Check if authorized demo login applies (Demo Admin testing only; Real Admin, Principal & Staff strictly use real SMS OTP)
        if (isDemoLogin(activePhone, role)) {
            console.log(`[ATTENDANCE DEMO] Demo OTP initiated for authorized ${role} user: ${maskPhone(activePhone)}`);
            const demoRes = handleDemoSendOtp(activePhone, role, db);
            return res.json(demoRes);
        }

        // 3. Security check: Rate Limiting (Max 5 OTP requests in 10 minutes)
        const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
        const otpCountRow = db.prepare(`
            SELECT COUNT(*) AS count 
            FROM attendance_otps 
            WHERE employee_id = ? AND created_at > datetime(?)
        `).get(activeEmpId, tenMinutesAgo);

        if (otpCountRow && otpCountRow.count >= 5) {
            console.warn(`[OTP FAILED] Rate limit reached for employee ${activeEmpId}: ${otpCountRow.count} requests in last 10 mins.`);
            return res.status(429).json({ error: 'Too many OTP requests. Please try again after 10 minutes.' });
        }

        // 4. Security check: One active OTP per employee
        db.prepare('UPDATE attendance_otps SET is_used = 1 WHERE employee_id = ? AND is_used = 0').run(activeEmpId);

        // 5. Generate random 6-digit OTP
        const otp = crypto.randomInt(100000, 1000000).toString();

        // 6. Hash OTP before storing (using SHA-256)
        const hashedOtp = crypto.createHash('sha256').update(otp).digest('hex');
        
        // 7. Calculate expiration time (5 minutes)
        const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();

        // 8. Save OTP to database (initial attempts = 0)
        db.prepare(`
            INSERT INTO attendance_otps (employee_id, otp, expires_at, is_used, attempts) 
            VALUES (?, ?, ?, 0, 0)
        `).run(activeEmpId, hashedOtp, expiresAt);

        // Also sync to otps table for cross-compatibility
        try {
            db.prepare('INSERT OR REPLACE INTO otps (phone, otp, expires_at, attempts) VALUES (?, ?, ?, 0)').run('+91' + activePhone.replace(/\D/g, '').slice(-10), hashedOtp, expiresAt);
            db.prepare('INSERT OR REPLACE INTO otps (phone, otp, expires_at, attempts) VALUES (?, ?, ?, 0)').run(activePhone.replace(/\D/g, '').slice(-10), hashedOtp, expiresAt);
        } catch (syncErr) {
            console.warn('[OTP SYNC WARNING] Failed to mirror OTP to otps table:', syncErr.message);
        }

        console.log(`[OTP GENERATED] OTP created for employee ID: ${activeEmpId} (Expires: ${expiresAt})`);

        // 9. Send real-time OTP to registered mobile number
        let smsResult;
        try {
            smsResult = await sendAttendanceOTP(activePhone, otp);
        } catch (smsError) {
            console.error(`[SMS Gateway Exception] Failed to deliver SMS:`, smsError.message);
            smsResult = { success: false, error: smsError.message };
        }

        if (!smsResult.success) {
            console.error(`[SMS FAILED] Gateway delivery failed for ${maskPhone(activePhone)}:`, smsResult.error);
            return res.status(503).json({ 
                success: false, 
                error: 'SMS service is temporarily unavailable. Please verify mobile reception or try again shortly.'
            });
        }

        res.json({ 
            success: true, 
            message: 'OTP request submitted. Please check your registered mobile phone.'
        });

    } catch (err) {
        console.error('Error in sendOTP:', err.stack || err.message || err);
        res.status(500).json({ error: 'Internal server error during OTP generation.' });
    }
};

exports.verifyOTP = async (req, res) => {
    try {
        const { employeeId, phone, otp, lat, lng, role } = req.body;
        const now = new Date();

        // 1. Input Validation
        if ((!employeeId || typeof employeeId !== 'string' || employeeId.trim() === '') &&
            (!phone || typeof phone !== 'string' || phone.trim() === '')) {
            return res.status(400).json({ error: 'Mobile number or Employee ID is required.' });
        }
        if (!otp || typeof otp !== 'string' || otp.trim() === '') {
            return res.status(400).json({ error: 'OTP is required.' });
        }

        const cleanOtp = otp.trim();

        let user;
        if (phone && phone.trim() !== '') {
            const rawPhone = phone.trim();
            const digits = rawPhone.replace(/\D/g, '');
            const tenDigits = digits.length >= 10 ? digits.slice(-10) : digits;
            const withPlus91 = '+91' + tenDigits;
            const with91 = '91' + tenDigits;
            const withZero = '0' + tenDigits;
            user = db.prepare(`
                SELECT * FROM users 
                WHERE phone IN (?, ?, ?, ?, ?) 
                   OR phone LIKE ?
            `).get(rawPhone, tenDigits, withPlus91, with91, withZero, `%${tenDigits}`);
        } else {
            const cleanEmpId = employeeId.trim();
            user = db.prepare("SELECT * FROM users WHERE employee_id = ?").get(cleanEmpId);
        }

        if (!user) {
            console.warn('[OTP VERIFY FAILED] User not found:', { phone: maskPhone(phone), empId: employeeId });
            return res.status(404).json({ error: 'User not found. Please register first.' });
        }

        if (user.status !== 'active' && user.status !== 'approved') {
            return res.status(403).json({ error: 'Your account is inactive. Please contact the administrator.' });
        }

        // Validate user role matches the selected role
        if (role) {
            const dbRole = user.role?.toLowerCase();
            const targetRole = role.toLowerCase();
            const rolesMatch = dbRole === targetRole || 
                               ((dbRole === 'hoi' || dbRole === 'principal') && 
                                (targetRole === 'hoi' || targetRole === 'principal'));
            if (!rolesMatch) {
                const displayRole = targetRole === 'hoi' || targetRole === 'principal' ? 'Principal' : targetRole.charAt(0).toUpperCase() + targetRole.slice(1);
                console.warn('[OTP VERIFY FAILED] Role mismatch:', { phone: maskPhone(phone), dbRole, targetRole });
                return res.status(403).json({ error: `User is not registered as ${displayRole}.` });
            }
        }

        const activeEmpId = user.employee_id || `EMP-${user.phone}`;
        const activePhone = user.phone;

        // Strictly enforce Principal / HOI access: only the permanent registered Principal number is accepted
        const activeTenDigits = String(activePhone || '').replace(/\D/g, '').slice(-10);
        const isPrincipalUser = (role && ['hoi', 'principal'].includes(role.toLowerCase())) || (user.role && ['hoi', 'principal'].includes(user.role.toLowerCase()));
        if (isPrincipalUser && activeTenDigits !== PRINCIPAL_CONSTANT_PHONE) {
            console.warn('[OTP VERIFY FAILED] Unauthorized principal access attempt:', { phone: maskPhone(activePhone), role });
            return res.status(403).json({ error: 'This mobile number is not authorized for Principal access.' });
        }

        // 2. Lockout check
        const lockout = checkLockout(activeEmpId) || checkLockout(activePhone);
        if (lockout) {
            const lockTime = new Date(lockout.locked_until).toLocaleTimeString();
            console.warn(`[OTP VERIFY FAILED] Account locked: ${activeEmpId} until ${lockout.locked_until}`);
            return res.status(423).json({
                error: `Account is temporarily locked due to multiple failed verification attempts. Locked until: ${lockTime}`
            });
        }

        if (isDemoLogin(activePhone, role)) {
            console.log(`[ATTENDANCE DEMO] Verifying demo OTP for authorized ${role} user: ${maskPhone(activePhone)}`);
            const demoRes = verifyDemoOtp(activePhone, role, cleanOtp, db);
            if (!demoRes || !demoRes.success) {
                const statusCode = demoRes?.locked ? 423 : 400;
                return res.status(statusCode).json({ error: demoRes?.error || 'Invalid OTP' });
            }
        } else {
            // 3. Find the latest unused OTP for the employee
            let latestOtpRow = db.prepare(`
                SELECT * FROM attendance_otps 
                WHERE employee_id = ? 
                ORDER BY id DESC 
                LIMIT 1
            `).get(activeEmpId);

            // Fallback check against otps table if needed
            if (!latestOtpRow) {
                try {
                    const otpRow = db.prepare('SELECT otp, expires_at, attempts FROM otps WHERE phone = ? OR phone = ? ORDER BY rowid DESC LIMIT 1').get(activePhone, activePhone.replace(/\D/g, '').slice(-10));
                    if (otpRow) {
                        latestOtpRow = {
                            id: null,
                            otp: otpRow.otp,
                            expires_at: otpRow.expires_at,
                            attempts: otpRow.attempts,
                            is_used: 0
                        };
                    }
                } catch (fallbackErr) {
                    // Ignore fallback error
                }
            }

            if (!latestOtpRow) {
                console.warn(`[OTP VERIFY FAILED] No OTP record found for employee ${activeEmpId}`);
                return res.status(400).json({ error: 'OTP not found. Please request a new one.' });
            }

            // 4. Check if it has already been used
            if (latestOtpRow.is_used === 1) {
                console.warn(`[OTP VERIFY FAILED] OTP already used for employee ${activeEmpId}`);
                return res.status(400).json({ error: 'OTP has already been used. Please request a new one.' });
            }

            // 5. Check whether it has expired
            const expiresAt = latestOtpRow ? new Date(latestOtpRow.expires_at) : null;
            if (expiresAt && now > expiresAt) {
                console.warn(`[OTP VERIFY FAILED] OTP expired for employee ${activeEmpId}`);
                if (latestOtpRow.id) {
                    db.prepare('UPDATE attendance_otps SET is_used = 1 WHERE id = ?').run(latestOtpRow.id);
                }
                return res.status(400).json({ error: 'OTP has expired. Please request a new one.' });
            }

            // 6. Verify correct OTP (hash and compare)
            const hashedInput = crypto.createHash('sha256').update(cleanOtp).digest('hex');
            if (latestOtpRow.otp !== hashedInput) {
                const attempts = (latestOtpRow.attempts || 0) + 1;
                if (latestOtpRow.id) {
                    db.prepare('UPDATE attendance_otps SET attempts = ? WHERE id = ?').run(attempts, latestOtpRow.id);
                }

                if (attempts >= 5) {
                    const lockUntil = new Date(Date.now() + 15 * 60 * 1000).toISOString();
                    db.prepare(`
                        INSERT INTO auth_lockouts (identifier, locked_until, reason) 
                        VALUES (?, ?, ?)
                    `).run(activeEmpId, lockUntil, 'Exceeded 5 failed OTP verification attempts');

                    if (latestOtpRow.id) {
                        db.prepare('UPDATE attendance_otps SET is_used = 1 WHERE id = ?').run(latestOtpRow.id);
                    }
                    db.prepare('DELETE FROM otps WHERE phone = ? OR phone = ?').run(activePhone, activePhone.replace(/\D/g, '').slice(-10));

                    console.warn(`[AUTH LOCKOUT] Account locked for 15 mins: ${activeEmpId}`);
                    return res.status(423).json({
                        error: 'Account locked for 15 minutes due to 5 consecutive failed OTP verification attempts. This OTP has been invalidated. Please request a new one.'
                    });
                }

                const remaining = 5 - attempts;
                console.warn(`[OTP VERIFY FAILED] Invalid OTP code submitted for employee ${activeEmpId} (${attempts}/5)`);
                return res.status(400).json({
                    error: `Invalid OTP code. Please try again. (${remaining} attempt${remaining === 1 ? '' : 's'} remaining)`
                });
            }

            // 7. Successful validation: Mark OTP as used immediately (single-use guarantee)
            if (latestOtpRow) {
                if (latestOtpRow.id) {
                    db.prepare('UPDATE attendance_otps SET is_used = 1 WHERE id = ?').run(latestOtpRow.id);
                }
                db.prepare('DELETE FROM otps WHERE phone = ? OR phone = ?').run(activePhone, activePhone.replace(/\D/g, '').slice(-10));
            }
        }
        console.log(`[OTP VERIFY SUCCESS] OTP verified for employee ID: ${activeEmpId}`);

        // 8. Generate JWT token
        const token = jwt.sign(
            { id: user.id, role: user.role, employeeId: user.employee_id }, 
            process.env.JWT_SECRET, 
            { expiresIn: '7d' }
        );

        // Set secure HTTP-only session cookie
        try {
            res.cookie('token', token, getAuthCookieOptions());
        } catch (cookieErr) {
            console.warn('[ATTENDANCE AUTH] Could not set session cookie:', cookieErr.message);
        }

        // 9. Punch in / out action (if coordinates are provided)
        if (lat !== undefined && lng !== undefined && lat !== null && lng !== null && lat !== '' && lng !== '') {
            const latitude = typeof lat === 'number' ? lat : parseFloat(lat);
            const longitude = typeof lng === 'number' ? lng : parseFloat(lng);

            if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
                return res.status(400).json({ error: 'Invalid coordinates provided. Latitude must be between -90 and 90, and longitude between -180 and 180 degrees.' });
            }

            console.log(`[OTP PUNCH] Processing punch for user ID: ${user.id}`);

            const today = getKolkataDate(now);
            const timeString = getKolkataTimeString(now);
            const utcString = now.toISOString();

            // Check if already exist for today
            let record = db.prepare('SELECT * FROM attendance WHERE user_id = ? AND date = ?').get(user.id, today);
            
            // Check Geofence
            const distance = getDistanceFromLatLonInMeters(latitude, longitude, CAMPUS_LAT, CAMPUS_LNG);
            const isInside = isPointInPolygon(latitude, longitude, CAMPUS_GEOFENCE) || Math.round(distance) <= GEOFENCE_RADIUS_METERS;

            // Case 1: User has already completed punch-out today
            if (record && record.punch_out_time) {
                if (isInside) {
                    db.prepare(`
                        UPDATE attendance 
                        SET punch_out_time = NULL, punch_out_utc = NULL, location_lat_out = NULL, location_lng_out = NULL, distance_out = NULL 
                        WHERE id = ?
                    `).run(record.id);

                    db.prepare(`
                        UPDATE employee_locations 
                        SET is_tracking = 1, is_inside_campus = 1, latitude = ?, longitude = ?, timestamp = ? 
                        WHERE user_id = ?
                    `).run(latitude, longitude, utcString, user.id);

                    const updatedRecord = db.prepare('SELECT * FROM attendance WHERE id = ?').get(record.id);
                    if (typeof db.checkpoint === 'function') db.checkpoint();
                    console.log(`[OTP PUNCH-IN RESUME] User ${user.id} returned inside campus and resumed duty.`);
                    return res.json({
                        success: true,
                        otpVerified: true,
                        token,
                        user,
                        message: 'Punched In successfully (Resumed Duty)',
                        isResumed: true,
                        punchRecord: updatedRecord
                    });
                } else {
                    return res.status(400).json({
                        error: `You are outside the campus geofence. Distance: ${Math.round(distance)}m.`,
                        distance: Math.round(distance)
                    });
                }
            }

            // Case 2: Currently punched in -> Performing punch-out
            if (record) {
                // Punch Out - Can occur inside or upon exiting campus geofence
                const distanceOut = distance;
                db.prepare(`
                    UPDATE attendance 
                    SET punch_out_time = ?, punch_out_utc = ?, location_lat_out = ?, location_lng_out = ?, distance_out = ? 
                    WHERE id = ?
                `).run(timeString, utcString, latitude, longitude, distanceOut, record.id);
                
                // Stop location tracking
                db.prepare(`
                    UPDATE employee_locations 
                    SET is_tracking = 0, is_inside_campus = ?, latitude = ?, longitude = ?, timestamp = ? 
                    WHERE user_id = ?
                `).run(isInside ? 1 : 0, latitude, longitude, utcString, user.id);

                const updatedRecord = db.prepare('SELECT * FROM attendance WHERE id = ?').get(record.id);
                if (typeof db.checkpoint === 'function') db.checkpoint();
                console.log(`[OTP PUNCH-OUT SUCCESS] Punched Out successfully for user ${user.id}`);
                return res.json({
                    success: true,
                    otpVerified: true,
                    token,
                    user,
                    message: 'Punched Out successfully',
                    punchRecord: updatedRecord
                });
            } else {
                // Case 3: Initial Punch In strictly requires staff member to be inside assigned campus geofence
                if (!isInside) {
                    console.log(`[OTP PUNCH-IN REJECTED] Outside geofence for user ID ${user.id} (${Math.round(distance)}m away)`);
                    return res.status(400).json({
                        error: `You are outside the campus geofence. Distance: ${Math.round(distance)}m.`,
                        distance: Math.round(distance)
                    });
                }

                const { hour, minute } = getKolkataHourAndMinute(now);
                const isLate = (hour > DUTY_START_HOUR || (hour === DUTY_START_HOUR && minute > LATE_THRESHOLD_MINUTE)) ? 1 : 0;
                const roleVal = (user.role === 'hoi' || user.role === 'principal') ? 'PRINCIPAL' : 'STAFF';
                const statusVal = isLate ? 'late' : 'present';

                let runResult;
                try {
                    runResult = db.prepare(`
                        INSERT INTO attendance (user_id, date, punch_in_time, punch_in_utc, location_lat, location_lng, is_late, role, distance, status) 
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    `).run(user.id, today, timeString, utcString, latitude, longitude, isLate, roleVal, distance, statusVal);
                } catch (err) {
                    if (err.code === 'SQLITE_CONSTRAINT_UNIQUE' || (err.message && err.message.includes('UNIQUE constraint failed'))) {
                        return res.status(400).json({ error: 'Already punched in for today.' });
                    }
                    throw err;
                }

                // Seed location tracking as active
                db.prepare(`
                    INSERT INTO employee_locations (user_id, latitude, longitude, accuracy, timestamp, is_inside_campus, is_tracking)
                    VALUES (?, ?, ?, ?, ?, ?, 1)
                    ON CONFLICT(user_id) DO UPDATE SET
                        latitude = excluded.latitude,
                        longitude = excluded.longitude,
                        accuracy = excluded.accuracy,
                        timestamp = excluded.timestamp,
                        is_inside_campus = excluded.is_inside_campus,
                        is_tracking = 1
                `).run(user.id, latitude, longitude, null, utcString, 1);

                const newRecord = db.prepare('SELECT * FROM attendance WHERE id = ?').get(runResult.lastInsertRowid);
                if (typeof db.checkpoint === 'function') db.checkpoint();
                console.log(`[OTP PUNCH-IN SUCCESS] Punched In successfully for user ${user.id} ${isLate ? '(Late)' : '(On Time)'}`);
                
                return res.json({
                    success: true,
                    otpVerified: true,
                    token,
                    user,
                    message: `Punched In successfully ${isLate ? '(Late)' : '(On Time)'}`,
                    isLate: !!isLate,
                    punchRecord: newRecord
                });
            }
        }

        // Default response: OTP verified, return user session token
        res.json({
            success: true,
            otpVerified: true,
            token,
            user,
            message: 'OTP verified successfully.'
        });

    } catch (err) {
        console.error('Error in verifyOTP:', err);
        res.status(500).json({ error: 'Internal server error during OTP verification.' });
    }
};

exports.updateLocation = (req, res) => {
    const { lat, lng, accuracy, timestamp: clientTimestamp, locations } = req.body;
    const userId = req.user.id;

    // Verify user is currently punched in (date = today, punch_out_time IS NULL)
    const today = getKolkataDate();
    const record = db.prepare('SELECT * FROM attendance WHERE user_id = ? AND date = ?').get(userId, today);

    if (!record || record.punch_out_time) {
        // If not punched in, we shouldn't keep tracking
        db.prepare('UPDATE employee_locations SET is_tracking = 0 WHERE user_id = ?').run(userId);
        return res.status(400).json({ error: 'User is not currently punched in.' });
    }

    // Support batch / offline queued location submissions
    if (Array.isArray(locations) && locations.length > 0) {
        const validPoints = locations.filter(loc => {
            const latitude = parseFloat(loc.lat);
            const longitude = parseFloat(loc.lng);
            return !isNaN(latitude) && !isNaN(longitude);
        });

        if (validPoints.length === 0) {
            return res.status(400).json({ error: 'No valid coordinates in location batch.' });
        }

        // Get the most recent location point from the batch
        const latestPoint = validPoints[validPoints.length - 1];
        const latitude = parseFloat(latestPoint.lat);
        const longitude = parseFloat(latestPoint.lng);
        const accuracyVal = latestPoint.accuracy !== undefined ? parseFloat(latestPoint.accuracy) : null;

        let recordTimestamp = new Date().toISOString();
        if (latestPoint.timestamp) {
            const parsed = new Date(latestPoint.timestamp);
            if (!isNaN(parsed.getTime()) && parsed.getTime() <= Date.now() + 5 * 60 * 1000) {
                recordTimestamp = parsed.toISOString();
            }
        }

        const distance = getDistanceFromLatLonInMeters(latitude, longitude, CAMPUS_LAT, CAMPUS_LNG);
        const isInside = isPointInPolygon(latitude, longitude, CAMPUS_GEOFENCE) || Math.round(distance) <= GEOFENCE_RADIUS_METERS;

        db.prepare(`
            INSERT INTO employee_locations (user_id, latitude, longitude, accuracy, timestamp, is_inside_campus, is_tracking)
            VALUES (?, ?, ?, ?, ?, ?, 1)
            ON CONFLICT(user_id) DO UPDATE SET
                latitude = excluded.latitude,
                longitude = excluded.longitude,
                accuracy = excluded.accuracy,
                timestamp = excluded.timestamp,
                is_inside_campus = excluded.is_inside_campus,
                is_tracking = 1
        `).run(userId, latitude, longitude, accuracyVal, recordTimestamp, isInside ? 1 : 0);

        return res.json({ success: true, processedCount: validPoints.length, isInsideCampus: isInside });
    }

    if (lat === undefined || lng === undefined || lat === null || lng === null || lat === '' || lng === '') {
        return res.status(400).json({ error: 'Latitude and Longitude are required.' });
    }

    const latitude = typeof lat === 'number' ? lat : parseFloat(lat);
    const longitude = typeof lng === 'number' ? lng : parseFloat(lng);

    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
        return res.status(400).json({ error: 'Invalid coordinates provided. Latitude must be between -90 and 90, and longitude between -180 and 180 degrees.' });
    }

    const distance = getDistanceFromLatLonInMeters(latitude, longitude, CAMPUS_LAT, CAMPUS_LNG);
    const isInside = isPointInPolygon(latitude, longitude, CAMPUS_GEOFENCE) || Math.round(distance) <= GEOFENCE_RADIUS_METERS;
    
    let timestamp = new Date().toISOString();
    if (clientTimestamp) {
        const parsed = new Date(clientTimestamp);
        if (!isNaN(parsed.getTime()) && parsed.getTime() <= Date.now() + 5 * 60 * 1000) {
            timestamp = parsed.toISOString();
        }
    }

    db.prepare(`
        INSERT INTO employee_locations (user_id, latitude, longitude, accuracy, timestamp, is_inside_campus, is_tracking)
        VALUES (?, ?, ?, ?, ?, ?, 1)
        ON CONFLICT(user_id) DO UPDATE SET
            latitude = excluded.latitude,
            longitude = excluded.longitude,
            accuracy = excluded.accuracy,
            timestamp = excluded.timestamp,
            is_inside_campus = excluded.is_inside_campus,
            is_tracking = 1
    `).run(userId, latitude, longitude, accuracy !== undefined ? parseFloat(accuracy) : null, timestamp, isInside ? 1 : 0);

    res.json({ success: true, isInsideCampus: isInside });
};

exports.getEmployeeLocations = (req, res) => {
    const today = getKolkataDate();

    try {
        const employees = db.prepare(`
            SELECT 
                el.user_id as userId,
                u.name,
                u.employee_id as employeeId,
                el.latitude,
                el.longitude,
                el.accuracy,
                el.timestamp,
                el.is_inside_campus as isInsideCampus,
                a.punch_in_time as punchInTime
            FROM employee_locations el
            JOIN users u ON el.user_id = u.id
            JOIN attendance a ON el.user_id = a.user_id AND a.date = ? AND a.punch_out_time IS NULL
            WHERE el.is_tracking = 1
        `).all(today);

        // Convert is_inside_campus column from integer (0/1) to boolean
        const formattedEmployees = employees.map(emp => ({
            ...emp,
            isInsideCampus: !!emp.isInsideCampus
        }));

        res.json({ success: true, employees: formattedEmployees });
    } catch (err) {
        console.error('Error fetching employee locations:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

exports.autoPunchOut = (req, res) => {
    req.body = { ...(req.body || {}), isAutoExit: true };
    return exports.punch(req, res);
};

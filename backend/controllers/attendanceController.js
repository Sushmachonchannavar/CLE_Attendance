const db = require('../database');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { sendAttendanceOTP, maskPhone } = require('../utils/sms');
const { getAuthCookieOptions } = require('../utils/cookies');
const { isDemoLogin, handleDemoSendOtp, verifyDemoOtp } = require('../utils/demoAuth');
const {
    getKolkataDate,
    getKolkataTimeString,
    getKolkataHourAndMinute,
    parseAttendanceInstantMs,
    calculateWorkingHours,
    isValidDateString,
    resolveSavedPunchTimeDisplay,
    normalizeAttendanceRecord
} = require('../utils/time');
const { emitAttendanceUpdate, subscribeAttendanceUpdates } = require('../utils/attendanceEvents');
const { resolveInstituteScope, buildInstituteUserCondition, getUserInstituteId } = require('../utils/institutes');

const MIN_MOVEMENT_METERS = 5;
const AUTO_EXIT_REQUIRED_STREAK = 3;
const AUTO_EXIT_MAX_ACCURACY_METERS = 80;

function parseLocationTimestamp(rawTimestamp, fallbackIso = new Date().toISOString()) {
    if (!rawTimestamp) return fallbackIso;
    const parsed = new Date(rawTimestamp);
    if (!Number.isNaN(parsed.getTime()) && parsed.getTime() <= Date.now() + 5 * 60 * 1000) {
        return parsed.toISOString();
    }
    return fallbackIso;
}

/**
 * Saves a GPS point to employee_location_history if meaningful movement (>= 5m)
 * or explicit lifecycle boundary ('punch_in', 'resume', 'punch_out').
 * Prevents duplicate stationary coordinate rows.
 */
function recordMovementPoint({
    userId,
    attendanceId = null,
    date,
    latitude,
    longitude,
    accuracy = null,
    isInside = true,
    pointType = 'movement',
    recordedAt
}) {
    const cleanAccuracy = accuracy !== undefined && accuracy !== null && Number.isFinite(Number(accuracy))
        ? Number(accuracy)
        : null;
    const timestampIso = recordedAt || new Date().toISOString();

    const lastPoint = db.prepare(`
        SELECT id, latitude, longitude, point_type
        FROM employee_location_history
        WHERE user_id = ? AND date = ?
        ORDER BY recorded_at DESC, id DESC
        LIMIT 1
    `).get(userId, date);

    if (lastPoint) {
        const movedMeters = getDistanceFromLatLonInMeters(lastPoint.latitude, lastPoint.longitude, latitude, longitude);
        if (pointType === 'movement' && movedMeters < MIN_MOVEMENT_METERS) {
            return { inserted: false, movedMeters };
        }
        if ((pointType === 'punch_in' || pointType === 'resume') && movedMeters < 1 && lastPoint.point_type === pointType) {
            return { inserted: false, movedMeters };
        }
    }

    const res = db.prepare(`
        INSERT INTO employee_location_history (
            user_id, attendance_id, date, latitude, longitude, accuracy, is_inside_campus, point_type, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(userId, attendanceId, date, latitude, longitude, cleanAccuracy, isInside ? 1 : 0, pointType, timestampIso);

    return { inserted: true, id: res.lastInsertRowid };
}

function upsertCurrentEmployeeLocation({ userId, latitude, longitude, accuracy = null, timestamp, isInside, isTracking, outsideStreak = 0 }) {
    const cleanAccuracy = accuracy !== undefined && accuracy !== null && Number.isFinite(Number(accuracy))
        ? Number(accuracy)
        : null;
    const cleanStreak = Number.isInteger(outsideStreak) && outsideStreak >= 0 ? outsideStreak : 0;
    db.prepare(`
        INSERT INTO employee_locations (user_id, latitude, longitude, accuracy, timestamp, is_inside_campus, is_tracking, outside_streak)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
            latitude = excluded.latitude,
            longitude = excluded.longitude,
            accuracy = excluded.accuracy,
            timestamp = excluded.timestamp,
            is_inside_campus = excluded.is_inside_campus,
            is_tracking = excluded.is_tracking,
            outside_streak = excluded.outside_streak
    `).run(userId, latitude, longitude, cleanAccuracy, timestamp, isInside ? 1 : 0, isTracking ? 1 : 0, cleanStreak);
}

function getTrailForUserDate(userId, dateStr, attendanceRow = null) {
    const rows = db.prepare(`
        SELECT latitude, longitude, accuracy, is_inside_campus, point_type, recorded_at
        FROM employee_location_history
        WHERE user_id = ? AND date = ?
        ORDER BY recorded_at ASC, id ASC
    `).all(userId, dateStr);

    if (rows && rows.length > 0) {
        return rows.map((pt) => ({
            lat: Number(pt.latitude),
            lng: Number(pt.longitude),
            accuracy: pt.accuracy !== null && pt.accuracy !== undefined ? Number(pt.accuracy) : null,
            isInsideCampus: !!pt.is_inside_campus,
            pointType: pt.point_type || 'movement',
            timestamp: pt.recorded_at
        }));
    }

    // Legacy fallback: synthesize start/end points from pre-migration attendance rows
    const fallbackTrail = [];
    if (attendanceRow && attendanceRow.location_lat != null && attendanceRow.location_lng != null) {
        fallbackTrail.push({
            lat: Number(attendanceRow.location_lat),
            lng: Number(attendanceRow.location_lng),
            accuracy: null,
            isInsideCampus: true,
            pointType: 'punch_in',
            timestamp: attendanceRow.punch_in_utc || `${dateStr}T00:00:00.000Z`
        });
    }
    if (attendanceRow && attendanceRow.location_lat_out != null && attendanceRow.location_lng_out != null) {
        fallbackTrail.push({
            lat: Number(attendanceRow.location_lat_out),
            lng: Number(attendanceRow.location_lng_out),
            accuracy: null,
            isInsideCampus: true,
            pointType: 'punch_out',
            timestamp: attendanceRow.punch_out_utc || `${dateStr}T23:59:59.000Z`
        });
    }
    return fallbackTrail;
}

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

const DUTY_START_HOUR = 9;   // 9:00 AM
const LATE_THRESHOLD_MINUTE = 20; // 9:20 AM

function buildCompletedAttendancePayload(record) {
    const normalized = normalizeAttendanceRecord(record);
    return {
        error: `Attendance already completed for today at ${normalized?.punch_out_time || 'earlier'}. Duplicate punch-out or overwriting a completed record is not allowed.`,
        alreadyCompleted: true,
        punchOutTime: normalized?.punch_out_time || null,
        utcTime: normalized?.punch_out_utc || null,
        record: normalized
    };
}

function isAccuracyValidForAutoExit(accuracy) {
    if (accuracy === undefined || accuracy === null || accuracy === '') return true;
    const num = typeof accuracy === 'number' ? accuracy : parseFloat(accuracy);
    return Number.isFinite(num) && num >= 0 && num <= AUTO_EXIT_MAX_ACCURACY_METERS;
}

function resolveEffectiveExitDate({ eventTimestamp, isOfflineRetry, record, serverNow = new Date() }) {
    if (!isOfflineRetry || !eventTimestamp) {
        return serverNow;
    }

    const eventMs = Date.parse(eventTimestamp);
    if (!Number.isFinite(eventMs) || eventMs > serverNow.getTime() + 30000) {
        return serverNow;
    }

    const punchInMs = record
        ? parseAttendanceInstantMs({
            date: record.date,
            utcTimestamp: record.punch_in_utc,
            timeString: record.punch_in_time
        })
        : null;

    if (punchInMs !== null && eventMs < punchInMs) {
        return serverNow;
    }

    const eventDate = new Date(eventMs);
    if (record && getKolkataDate(eventDate) !== record.date) {
        // Allow genuine cross-midnight duty within 24h, reject stale unrelated dates
        if (punchInMs === null || eventMs - punchInMs > 24 * 60 * 60 * 1000) {
            return serverNow;
        }
    }

    return eventDate;
}

function emitUserAttendanceEvent({ type, userId, date, record }) {
    try {
        const u = db.prepare('SELECT institute_id, college, role FROM users WHERE id = ?').get(userId);
        const instituteId = u ? getUserInstituteId(u) : null;
        emitAttendanceUpdate({
            type,
            userId,
            instituteId,
            date,
            record
        });
    } catch (err) {
        console.warn('[SSE] Unable to resolve user institute for event:', err.message);
    }
}

function performAtomicPunchOut({
    userId,
    record,
    date,
    latitude,
    longitude,
    accuracy,
    distance,
    isInside,
    isAutoExit,
    now
}) {
    const timeString = getKolkataTimeString(now);
    const utcString = now.toISOString();
    const { totalWorkingHours } = calculateWorkingHours({
        ...record,
        punch_out_time: timeString,
        punch_out_utc: utcString
    }, now);

    const updateResult = db.prepare(`
        UPDATE attendance 
        SET punch_out_time = ?, punch_out_utc = ?, location_lat_out = ?, location_lng_out = ?, distance_out = ?, total_working_hours = ? 
        WHERE id = ? AND punch_out_time IS NULL AND punch_out_utc IS NULL
    `).run(timeString, utcString, latitude, longitude, distance, totalWorkingHours, record.id);

    if (updateResult.changes === 0) {
        const existingRecord = db.prepare('SELECT * FROM attendance WHERE id = ?').get(record.id);
        return {
            alreadyCompleted: true,
            record: normalizeAttendanceRecord(existingRecord)
        };
    }

    upsertCurrentEmployeeLocation({
        userId,
        latitude,
        longitude,
        accuracy,
        timestamp: utcString,
        isInside,
        isTracking: false,
        outsideStreak: 0
    });
    recordMovementPoint({
        userId,
        attendanceId: record.id,
        date,
        latitude,
        longitude,
        accuracy,
        isInside,
        pointType: 'punch_out',
        recordedAt: utcString
    });

    const updatedRecord = db.prepare('SELECT * FROM attendance WHERE id = ?').get(record.id);
    if (typeof db.checkpoint === 'function') db.checkpoint();

    const normalizedRecord = normalizeAttendanceRecord(updatedRecord);
    const isAuto = Boolean(isAutoExit || !isInside);
    emitUserAttendanceEvent({
        type: isAuto ? 'auto_punch_out' : 'manual_punch_out',
        userId,
        date,
        record: normalizedRecord
    });

    return {
        alreadyCompleted: false,
        isAuto,
        timeString,
        utcString,
        record: normalizedRecord
    };
}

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

    // Case 1: User has already completed punch-out today -> Preserve immutable completion timestamp
    if (record && (record.punch_out_time || record.punch_out_utc)) {
        const completedPayload = buildCompletedAttendancePayload(record);
        console.log(`[PUNCH REJECTED] User ${userId} already completed attendance at ${completedPayload.punchOutTime}.`);
        return res.status(409).json(completedPayload);
    }

    // Case 2: User is currently punched in -> Performing atomic Punch-Out!
    if (record) {
        const result = performAtomicPunchOut({
            userId,
            record,
            date: today,
            latitude,
            longitude,
            accuracy: req.body?.accuracy,
            distance,
            isInside,
            isAutoExit: req.body?.isAutoExit,
            now
        });

        if (result.alreadyCompleted) {
            return res.status(409).json(buildCompletedAttendancePayload(result.record));
        }

        console.log(`[PUNCH-OUT SUCCESS] User ${userId} punched out ${result.isAuto ? '(Automatic GPS Exit)' : '(Manual)'} at ${result.timeString} (${result.utcString}).`);

        return res.json({
            message: result.isAuto ? 'Automatic Punch-Out recorded on campus exit' : 'Punched Out successfully',
            time: result.timeString,
            utcTime: result.utcString,
            record: result.record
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

    // Seed location tracking as active & record initial punch-in movement coordinate
    upsertCurrentEmployeeLocation({
        userId,
        latitude,
        longitude,
        accuracy: req.body?.accuracy,
        timestamp: utcString,
        isInside: true,
        isTracking: true
    });

    const newRecord = db.prepare('SELECT * FROM attendance WHERE user_id = ? AND date = ?').get(userId, today);
    recordMovementPoint({
        userId,
        attendanceId: newRecord?.id || null,
        date: today,
        latitude,
        longitude,
        accuracy: req.body?.accuracy,
        isInside: true,
        pointType: 'punch_in',
        recordedAt: utcString
    });
    if (typeof db.checkpoint === 'function') db.checkpoint();

    const normalizedNewRecord = normalizeAttendanceRecord(newRecord);
    emitUserAttendanceEvent({
        type: 'punch_in',
        userId,
        date: today,
        record: normalizedNewRecord
    });

    return res.json({
        message: `Punched In successfully ${isLate ? '(Late)' : '(On Time)'}`,
        time: normalizedNewRecord?.punch_in_time || timeString,
        utcTime: utcString,
        isLate: !!isLate,
        record: normalizedNewRecord
    });
};

exports.getHistory = (req, res) => {
    const userId = req.user.id;
    const history = db.prepare('SELECT * FROM attendance WHERE user_id = ? ORDER BY date DESC LIMIT 30').all(userId);
    res.json(history.map(normalizeAttendanceRecord));
};

exports.getStatus = (req, res) => {
    const userId = req.user.id;
    const today = getKolkataDate();
    const record = db.prepare('SELECT * FROM attendance WHERE user_id = ? AND date = ?').get(userId, today);
    const normalizedRecord = normalizeAttendanceRecord(record);
    res.json({
        punchedIn: !!normalizedRecord,
        punchedOut: !!(normalizedRecord && (normalizedRecord.punch_out_time || normalizedRecord.punch_out_utc)),
        record: normalizedRecord
    });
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

            // Case 1: User has already completed punch-out today -> Reject duplicate/overwrite attempts
            if (record && (record.punch_out_time || record.punch_out_utc)) {
                const completedPayload = buildCompletedAttendancePayload(record);
                console.log(`[OTP PUNCH REJECTED] User ${user.id} already completed attendance at ${completedPayload.punchOutTime}.`);
                return res.status(409).json(completedPayload);
            }

            // Case 2: Currently punched in -> Performing atomic punch-out
            if (record) {
                const result = performAtomicPunchOut({
                    userId: user.id,
                    record,
                    date: today,
                    latitude,
                    longitude,
                    accuracy: req.body?.accuracy,
                    distance,
                    isInside,
                    isAutoExit: req.body?.isAutoExit,
                    now
                });

                if (result.alreadyCompleted) {
                    return res.status(409).json(buildCompletedAttendancePayload(result.record));
                }

                console.log(`[OTP PUNCH-OUT SUCCESS] Punched Out successfully for user ${user.id} at ${result.timeString} (${result.utcString})`);
                return res.json({
                    success: true,
                    otpVerified: true,
                    token,
                    user,
                    message: result.isAuto ? 'Automatic Punch-Out recorded on campus exit' : 'Punched Out successfully',
                    time: result.timeString,
                    utcTime: result.utcString,
                    punchRecord: result.record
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

                // Seed location tracking as active & record initial punch-in movement coordinate
                upsertCurrentEmployeeLocation({
                    userId: user.id,
                    latitude,
                    longitude,
                    accuracy: req.body?.accuracy,
                    timestamp: utcString,
                    isInside: true,
                    isTracking: true
                });
                recordMovementPoint({
                    userId: user.id,
                    attendanceId: runResult.lastInsertRowid,
                    date: today,
                    latitude,
                    longitude,
                    accuracy: req.body?.accuracy,
                    isInside: true,
                    pointType: 'punch_in',
                    recordedAt: utcString
                });

                const newRecord = db.prepare('SELECT * FROM attendance WHERE id = ?').get(runResult.lastInsertRowid);
                if (typeof db.checkpoint === 'function') db.checkpoint();
                const normalizedOtpRecord = normalizeAttendanceRecord(newRecord);
                emitUserAttendanceEvent({
                    type: 'punch_in',
                    userId: user.id,
                    date: today,
                    record: normalizedOtpRecord
                });
                console.log(`[OTP PUNCH-IN SUCCESS] Punched In successfully for user ${user.id} ${isLate ? '(Late)' : '(On Time)'}`);
                
                return res.json({
                    success: true,
                    otpVerified: true,
                    token,
                    user,
                    message: `Punched In successfully ${isLate ? '(Late)' : '(On Time)'}`,
                    isLate: !!isLate,
                    punchRecord: normalizedOtpRecord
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
    const serverNow = new Date();

    // Verify user is currently punched in (date = today, punch_out_time IS NULL)
    const today = getKolkataDate(serverNow);
    const record = db.prepare('SELECT * FROM attendance WHERE user_id = ? AND date = ?').get(userId, today);

    if (!record || record.punch_out_time || record.punch_out_utc) {
        // If not punched in or already punched out, keep tracking disabled
        db.prepare('UPDATE employee_locations SET is_tracking = 0, outside_streak = 0 WHERE user_id = ?').run(userId);
        return res.status(400).json({
            error: 'User is not currently punched in.',
            alreadyCompleted: Boolean(record && (record.punch_out_time || record.punch_out_utc)),
            record: record ? normalizeAttendanceRecord(record) : null
        });
    }

    const existingLocState = db.prepare('SELECT is_inside_campus, is_tracking, outside_streak FROM employee_locations WHERE user_id = ?').get(userId);
    if (existingLocState && (existingLocState.is_inside_campus === 0 || existingLocState.is_tracking === 0)) {
        db.prepare('UPDATE employee_locations SET is_tracking = 0 WHERE user_id = ?').run(userId);
        return res.status(403).json({
            error: 'Location update rejected: latest validated location is outside the campus circular geofence or tracking is stopped.',
            isInsideCampus: false,
            trackingStopped: true
        });
    }
    let outsideStreak = existingLocState?.outside_streak ? Number(existingLocState.outside_streak) : 0;

    // Support batch / offline queued location submissions (allow only inside-campus points; stop immediately on outside exit)
    if (Array.isArray(locations) && locations.length > 0) {
        const validPoints = locations
            .map((loc, idx) => ({
                idx,
                latitude: parseFloat(loc.lat),
                longitude: parseFloat(loc.lng),
                accuracy: loc.accuracy !== undefined && loc.accuracy !== null ? parseFloat(loc.accuracy) : null,
                timestamp: parseLocationTimestamp(loc.timestamp, serverNow.toISOString())
            }))
            .filter((p) => Number.isFinite(p.latitude) && Number.isFinite(p.longitude) && p.latitude >= -90 && p.latitude <= 90 && p.longitude >= -180 && p.longitude <= 180)
            .sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.idx - b.idx);

        if (validPoints.length === 0) {
            return res.status(400).json({ error: 'No valid coordinates in location batch.' });
        }

        let savedTrailCount = 0;
        let latestIsInside = true;
        let latestInsidePoint = null;
        let outsideRejected = false;

        db.transaction(() => {
            for (const pt of validPoints) {
                if (pt.accuracy !== null && pt.accuracy > 300) {
                    continue;
                }
                const ptDist = getDistanceFromLatLonInMeters(pt.latitude, pt.longitude, CAMPUS_LAT, CAMPUS_LNG);
                const ptInside = isPointInPolygon(pt.latitude, pt.longitude, CAMPUS_GEOFENCE) || Math.round(ptDist) <= GEOFENCE_RADIUS_METERS;

                if (!ptInside) {
                    if (!isAccuracyValidForAutoExit(pt.accuracy)) {
                        // Safely ignore inaccurate outside jitter without recording outside position
                        continue;
                    }
                    // Confirmed outside campus: immediately mark last validated state outside & stop tracking without saving outside live coordinates
                    latestIsInside = false;
                    outsideRejected = true;
                    db.prepare('UPDATE employee_locations SET is_inside_campus = 0, is_tracking = 0, outside_streak = ? WHERE user_id = ?').run(outsideStreak + 1, userId);
                    break;
                }

                outsideStreak = 0;
                latestInsidePoint = pt;

                const histRes = recordMovementPoint({
                    userId,
                    attendanceId: record.id,
                    date: today,
                    latitude: pt.latitude,
                    longitude: pt.longitude,
                    accuracy: pt.accuracy,
                    isInside: true,
                    pointType: 'movement',
                    recordedAt: pt.timestamp
                });
                if (histRes.inserted) savedTrailCount++;
            }

            if (!outsideRejected && latestInsidePoint) {
                upsertCurrentEmployeeLocation({
                    userId,
                    latitude: latestInsidePoint.latitude,
                    longitude: latestInsidePoint.longitude,
                    accuracy: latestInsidePoint.accuracy,
                    timestamp: latestInsidePoint.timestamp,
                    isInside: true,
                    isTracking: true,
                    outsideStreak: 0
                });
            }
        })();

        if (typeof db.checkpoint === 'function') db.checkpoint();

        if (outsideRejected) {
            return res.status(403).json({
                error: 'Location update rejected: coordinates crossed outside the campus circular geofence. GPS tracking stopped.',
                processedCount: validPoints.length,
                savedTrailCount,
                isInsideCampus: false,
                trackingStopped: true
            });
        }

        if (!latestInsidePoint) {
            return res.status(400).json({
                error: 'No accurate inside-campus GPS readings in batch.',
                ignored: true
            });
        }

        return res.json({
            success: true,
            processedCount: validPoints.length,
            savedTrailCount,
            isInsideCampus: true,
            outsideStreak: 0,
            timestamp: latestInsidePoint.timestamp
        });
    }

    if (lat === undefined || lng === undefined || lat === null || lng === null || lat === '' || lng === '') {
        return res.status(400).json({ error: 'Latitude and Longitude are required.' });
    }

    const latitude = typeof lat === 'number' ? lat : parseFloat(lat);
    const longitude = typeof lng === 'number' ? lng : parseFloat(lng);

    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
        return res.status(400).json({ error: 'Invalid coordinates provided. Latitude must be between -90 and 90, and longitude between -180 and 180 degrees.' });
    }

    const cleanAcc = accuracy !== undefined && accuracy !== null && accuracy !== '' && Number.isFinite(Number(accuracy))
        ? Number(accuracy)
        : null;
    if (cleanAcc !== null && (cleanAcc < 0 || cleanAcc > 300)) {
        return res.status(400).json({
            error: `GPS accuracy too low (±${Math.round(cleanAcc)}m). Reading ignored.`,
            ignored: true
        });
    }

    const distance = getDistanceFromLatLonInMeters(latitude, longitude, CAMPUS_LAT, CAMPUS_LNG);
    const isInside = isPointInPolygon(latitude, longitude, CAMPUS_GEOFENCE) || Math.round(distance) <= GEOFENCE_RADIUS_METERS;
    const timestamp = parseLocationTimestamp(clientTimestamp, serverNow.toISOString());

    if (!isInside) {
        if (!isAccuracyValidForAutoExit(cleanAcc)) {
            return res.status(400).json({
                error: `Inaccurate outside GPS reading (±${Math.round(cleanAcc)}m) ignored.`,
                ignored: true,
                isInsideCampus: true,
                outsideStreak
            });
        }

        // Confirmed outside campus: immediately stop tracking & reject location update without storing outside live tracking coordinates
        db.prepare('UPDATE employee_locations SET is_inside_campus = 0, is_tracking = 0, outside_streak = ? WHERE user_id = ?').run(outsideStreak + 1, userId);
        if (typeof db.checkpoint === 'function') db.checkpoint();

        return res.status(403).json({
            error: 'Location update rejected: coordinates are outside the campus circular geofence. GPS tracking stopped.',
            isInsideCampus: false,
            trackingStopped: true,
            distance: Math.round(distance)
        });
    }

    outsideStreak = 0;

    const histRes = recordMovementPoint({
        userId,
        attendanceId: record.id,
        date: today,
        latitude,
        longitude,
        accuracy: cleanAcc,
        isInside: true,
        pointType: 'movement',
        recordedAt: timestamp
    });

    upsertCurrentEmployeeLocation({
        userId,
        latitude,
        longitude,
        accuracy: cleanAcc,
        timestamp,
        isInside: true,
        isTracking: true,
        outsideStreak: 0
    });

    if (typeof db.checkpoint === 'function') db.checkpoint();

    res.json({ success: true, moved: histRes.inserted, isInsideCampus: true, outsideStreak: 0, timestamp });
};

exports.getEmployeeLocations = (req, res) => {
    const today = getKolkataDate();

    try {
        const scope = resolveInstituteScope(db, req.user);
        if (!scope.authorized) {
            return res.status(scope.status).json({ error: scope.error, code: scope.code });
        }

        const requestedDate = req.query?.date;
        const queryDate = isValidDateString(requestedDate) ? requestedDate : today;
        const isHistorical = queryDate !== today;

        const instFilter = scope.isScoped ? buildInstituteUserCondition('u', scope.instituteId) : null;
        const instSql = instFilter ? ` AND LOWER(u.role) = 'staff' AND ${instFilter.clause}` : '';
        const instParams = instFilter ? instFilter.params : [];

        const buildPayloadForRow = (row, activeFlag) => {
            const trail = getTrailForUserDate(row.userId, queryDate, row);
            const firstPt = trail[0] || null;
            const lastPt = trail[trail.length - 1] || null;

            const currentLat = row.latitude !== null && row.latitude !== undefined
                ? Number(row.latitude)
                : (lastPt ? lastPt.lat : (row.location_lat_out ?? row.location_lat ?? null));
            const currentLng = row.longitude !== null && row.longitude !== undefined
                ? Number(row.longitude)
                : (lastPt ? lastPt.lng : (row.location_lng_out ?? row.location_lng ?? null));

            const punchInLat = firstPt ? firstPt.lat : (row.location_lat !== null && row.location_lat !== undefined ? Number(row.location_lat) : currentLat);
            const punchInLng = firstPt ? firstPt.lng : (row.location_lng !== null && row.location_lng !== undefined ? Number(row.location_lng) : currentLng);

            const movedFromPunchInMeters = (punchInLat != null && punchInLng != null && currentLat != null && currentLng != null)
                ? Math.round(getDistanceFromLatLonInMeters(punchInLat, punchInLng, currentLat, currentLng))
                : 0;

            const isInsideVal = row.isInsideCampus !== undefined && row.isInsideCampus !== null
                ? !!row.isInsideCampus
                : (lastPt
                    ? lastPt.isInsideCampus
                    : (row.location_lat_out == null ||
                        isPointInPolygon(Number(row.location_lat_out), Number(row.location_lng_out), CAMPUS_GEOFENCE) ||
                        Math.round(getDistanceFromLatLonInMeters(Number(row.location_lat_out), Number(row.location_lng_out), CAMPUS_LAT, CAMPUS_LNG)) <= GEOFENCE_RADIUS_METERS));
            const isActiveLive = Boolean(activeFlag && isInsideVal);
            const trackingStatus = isActiveLive
                ? 'active'
                : (!isInsideVal ? 'outside_stopped' : (row.punchOutTime || row.punch_out_time ? 'completed' : 'stopped'));
            const trackingLabel = isActiveLive
                ? 'INSIDE CAMPUS • LIVE'
                : (!isInsideVal ? 'OUTSIDE CAMPUS • TRACKING STOPPED' : 'TRACKING STOPPED');

            return {
                userId: row.userId,
                name: row.name,
                employeeId: row.employeeId,
                college: row.college,
                instituteId: row.instituteId,
                latitude: currentLat,
                longitude: currentLng,
                punchInLatitude: punchInLat,
                punchInLongitude: punchInLng,
                accuracy: row.accuracy !== undefined && row.accuracy !== null ? Number(row.accuracy) : (lastPt?.accuracy ?? null),
                timestamp: row.timestamp || lastPt?.timestamp || row.punch_out_utc || row.punch_in_utc,
                isInsideCampus: isInsideVal,
                isTracking: isActiveLive,
                isLastKnown: !isActiveLive,
                locationKind: isActiveLive ? 'current_live' : 'last_known',
                trackingStatus,
                trackingLabel,
                punchInTime: row.punchInTime || row.punch_in_time || null,
                punchOutTime: row.punchOutTime || row.punch_out_time || null,
                totalWorkingHours: row.totalWorkingHours || row.total_working_hours || null,
                movedFromPunchInMeters,
                hasMoved: trail.length > 1 || movedFromPunchInMeters >= MIN_MOVEMENT_METERS,
                trailCount: trail.length,
                trail
            };
        };

        if (isHistorical) {
            const historicalRows = db.prepare(`
                SELECT
                    u.id AS userId,
                    u.name,
                    u.employee_id AS employeeId,
                    u.college,
                    u.institute_id AS instituteId,
                    a.location_lat,
                    a.location_lng,
                    a.location_lat_out,
                    a.location_lng_out,
                    a.punch_in_time AS punchInTime,
                    a.punch_out_time AS punchOutTime,
                    a.punch_in_utc,
                    a.punch_out_utc,
                    a.total_working_hours AS totalWorkingHours
                FROM users u
                LEFT JOIN attendance a ON a.id = (
                    SELECT a2.id FROM attendance a2
                    WHERE a2.user_id = u.id AND a2.date = ?
                    ORDER BY a2.id DESC LIMIT 1
                )
                WHERE (a.id IS NOT NULL OR EXISTS (
                    SELECT 1 FROM employee_location_history h WHERE h.user_id = u.id AND h.date = ?
                ))${instSql}
                ORDER BY u.name ASC
            `).all(queryDate, queryDate, ...instParams);

            const employees = historicalRows
                .map((row) => buildPayloadForRow(row, false))
                .filter((emp) => emp.latitude !== null && emp.longitude !== null);

            return res.json({
                success: true,
                date: queryDate,
                isHistorical: true,
                institute: scope.institute,
                employees,
                completedEmployees: employees
            });
        }

        // Live Today Mode: ONLY active punched-in staff currently INSIDE campus appear in active live positions
        const activeRows = db.prepare(`
            SELECT 
                el.user_id AS userId,
                u.name,
                u.employee_id AS employeeId,
                u.college,
                u.institute_id AS instituteId,
                el.latitude,
                el.longitude,
                el.accuracy,
                el.timestamp,
                el.is_inside_campus AS isInsideCampus,
                a.location_lat,
                a.location_lng,
                a.punch_in_time AS punchInTime,
                a.punch_out_time AS punchOutTime,
                a.punch_in_utc,
                a.total_working_hours AS totalWorkingHours
            FROM employee_locations el
            JOIN users u ON el.user_id = u.id
            JOIN attendance a ON el.user_id = a.user_id AND a.date = ? AND a.punch_out_time IS NULL
            WHERE el.is_tracking = 1 AND el.is_inside_campus = 1${instSql}
            ORDER BY u.name ASC
        `).all(queryDate, ...instParams);

        // Stopped, Outside-Campus, and Completed staff today -> shown distinctly as Last Known Location
        const completedRows = db.prepare(`
            SELECT
                u.id AS userId,
                u.name,
                u.employee_id AS employeeId,
                u.college,
                u.institute_id AS instituteId,
                el.latitude AS latitude,
                el.longitude AS longitude,
                el.accuracy AS accuracy,
                el.timestamp AS timestamp,
                el.is_inside_campus AS isInsideCampus,
                a.location_lat,
                a.location_lng,
                a.location_lat_out,
                a.location_lng_out,
                a.punch_in_time AS punchInTime,
                a.punch_out_time AS punchOutTime,
                a.punch_in_utc,
                a.punch_out_utc,
                a.total_working_hours AS totalWorkingHours
            FROM attendance a
            JOIN users u ON a.user_id = u.id
            LEFT JOIN employee_locations el ON el.user_id = u.id
            WHERE a.date = ? AND (a.punch_out_time IS NOT NULL OR el.is_tracking = 0 OR el.is_inside_campus = 0)${instSql}
            ORDER BY a.id DESC
        `).all(queryDate, ...instParams);

        const employees = activeRows.map((row) => buildPayloadForRow(row, true));
        const completedEmployees = completedRows
            .map((row) => buildPayloadForRow(row, false))
            .filter((emp) => emp.latitude !== null && emp.longitude !== null);

        res.json({
            success: true,
            date: queryDate,
            isHistorical: false,
            institute: scope.institute,
            employees,
            completedEmployees
        });
    } catch (err) {
        console.error('Error fetching employee locations:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

exports.getEmployeeLocationHistory = (req, res) => {
    try {
        const scope = resolveInstituteScope(db, req.user);
        if (!scope.authorized) {
            return res.status(scope.status).json({ error: scope.error, code: scope.code });
        }

        const targetUserId = parseInt(req.params.userId, 10);
        if (!Number.isInteger(targetUserId) || targetUserId <= 0) {
            return res.status(400).json({ error: 'Valid staff userId is required.' });
        }

        const targetUser = db.prepare('SELECT id, name, employee_id, role, college, institute_id FROM users WHERE id = ?').get(targetUserId);
        if (!targetUser) {
            return res.status(404).json({ error: 'Staff member not found.' });
        }

        if (scope.isScoped) {
            const targetInstId = getUserInstituteId(targetUser);
            if (targetUser.role?.toLowerCase() !== 'staff' || targetInstId !== scope.instituteId) {
                return res.status(403).json({
                    error: 'Forbidden. You can only view movement history for staff in your selected institute.',
                    code: 'INSTITUTE_ACCESS_DENIED'
                });
            }
        }

        const today = getKolkataDate();
        const queryDate = isValidDateString(req.query?.date) ? req.query.date : today;
        const attendanceRow = db.prepare('SELECT * FROM attendance WHERE user_id = ? AND date = ? ORDER BY id DESC LIMIT 1').get(targetUserId, queryDate);
        const currentLoc = queryDate === today
            ? db.prepare('SELECT * FROM employee_locations WHERE user_id = ?').get(targetUserId)
            : null;
        const trail = getTrailForUserDate(targetUserId, queryDate, attendanceRow);

        return res.json({
            success: true,
            date: queryDate,
            employee: {
                userId: targetUser.id,
                name: targetUser.name,
                employeeId: targetUser.employee_id,
                college: targetUser.college,
                instituteId: targetUser.institute_id,
                isTracking: Boolean(currentLoc && currentLoc.is_tracking === 1 && attendanceRow && !attendanceRow.punch_out_time),
                punchInTime: attendanceRow?.punch_in_time || null,
                punchOutTime: attendanceRow?.punch_out_time || null,
                totalWorkingHours: attendanceRow?.total_working_hours || null
            },
            trail
        });
    } catch (err) {
        console.error('Error fetching employee location history:', err);
        return res.status(500).json({ error: 'Failed to load movement history.' });
    }
};

exports.autoPunchOut = (req, res) => {
    const { lat, lng, accuracy, eventTimestamp, isOfflineRetry } = req.body || {};
    const userId = req.user.id;
    const serverNow = new Date();
    const today = getKolkataDate(serverNow);

    if (lat === undefined || lng === undefined || lat === null || lng === null || lat === '' || lng === '') {
        return res.status(400).json({ error: 'Location coordinates are required for automatic punch-out.' });
    }

    const latitude = typeof lat === 'number' ? lat : parseFloat(lat);
    const longitude = typeof lng === 'number' ? lng : parseFloat(lng);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
        return res.status(400).json({ error: 'Invalid coordinates provided. Latitude must be between -90 and 90, and longitude between -180 and 180 degrees.' });
    }

    if (!isAccuracyValidForAutoExit(accuracy)) {
        return res.status(400).json({
            error: `GPS accuracy too weak (±${Math.round(Number(accuracy))}m) for automatic geofence punch-out.`
        });
    }

    const distance = getDistanceFromLatLonInMeters(latitude, longitude, CAMPUS_LAT, CAMPUS_LNG);
    const isInside = isPointInPolygon(latitude, longitude, CAMPUS_GEOFENCE) || Math.round(distance) <= GEOFENCE_RADIUS_METERS;
    if (isInside) {
        return res.status(400).json({
            error: 'Automatic punch-out rejected: coordinates are still inside the campus geofence.',
            isInsideCampus: true,
            distance: Math.round(distance)
        });
    }

    const record = db.prepare('SELECT * FROM attendance WHERE user_id = ? AND date = ?').get(userId, today);
    if (!record) {
        return res.status(400).json({ error: 'No active punch-in attendance record found for today.' });
    }

    if (record.punch_out_time || record.punch_out_utc) {
        const completedPayload = buildCompletedAttendancePayload(record);
        console.log(`[AUTO PUNCH-OUT REJECTED] User ${userId} already completed attendance at ${completedPayload.punchOutTime}.`);
        return res.status(409).json(completedPayload);
    }

    const effectiveNow = resolveEffectiveExitDate({
        eventTimestamp,
        isOfflineRetry: Boolean(isOfflineRetry),
        record,
        serverNow
    });

    const result = performAtomicPunchOut({
        userId,
        record,
        date: today,
        latitude,
        longitude,
        accuracy,
        distance,
        isInside: false,
        isAutoExit: true,
        now: effectiveNow
    });

    if (result.alreadyCompleted) {
        return res.status(409).json(buildCompletedAttendancePayload(result.record));
    }

    console.log(`[AUTO PUNCH-OUT SUCCESS] User ${userId} punched out (Automatic GPS Exit${isOfflineRetry ? ', Offline Sync' : ''}) at ${result.timeString} (${result.utcString}).`);

    return res.json({
        success: true,
        message: 'Automatic Punch-Out recorded on campus exit',
        time: result.timeString,
        utcTime: result.utcString,
        record: result.record
    });
};

exports.streamAttendanceEvents = (req, res) => {
    const scope = resolveInstituteScope(db, req.user);
    if (!scope.authorized) {
        return res.status(scope.status).json({ error: scope.error, code: scope.code });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
        res.flushHeaders();
    }

    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, instituteId: scope.instituteId || null })}\n\n`);

    const unsubscribe = subscribeAttendanceUpdates((payload) => {
        if (scope.isScoped && payload.instituteId !== scope.instituteId) {
            return;
        }
        try {
            res.write(`event: attendance-updated\ndata: ${JSON.stringify(payload)}\n\n`);
        } catch (err) {
            // Stream closing handled below
        }
    });

    const keepalive = setInterval(() => {
        try {
            res.write(': keepalive\n\n');
        } catch {
            clearInterval(keepalive);
            unsubscribe();
        }
    }, 25000);

    req.on('close', () => {
        clearInterval(keepalive);
        unsubscribe();
        res.end();
    });
};

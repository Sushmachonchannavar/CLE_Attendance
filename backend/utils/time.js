/**
 * Canonical Time and Date Utilities for CLE Society Attendance System
 * Timezone: Asia/Kolkata (IST = UTC + 5:30)
 */

function getKolkataDate(date = new Date()) {
    const d = (date instanceof Date) ? date : new Date(date);
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(d);
}

function getKolkataTimeString(date = new Date()) {
    const d = (date instanceof Date) ? date : new Date(date);
    return d.toLocaleTimeString('en-US', {
        timeZone: 'Asia/Kolkata',
        hour12: true
    });
}

function getKolkataHourAndMinute(date = new Date()) {
    const d = (date instanceof Date) ? date : new Date(date);
    const hour = parseInt(new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Kolkata',
        hour: 'numeric',
        hourCycle: 'h23'
    }).format(d), 10);
    const minute = parseInt(new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Kolkata',
        minute: 'numeric'
    }).format(d), 10);
    return { hour, minute };
}

function isValidDateString(str) {
    if (!str || typeof str !== 'string') return false;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
    const parts = str.split('-');
    const year = parseInt(parts[0], 10);
    const month = parseInt(parts[1], 10);
    const day = parseInt(parts[2], 10);
    if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
    const d = new Date(Date.UTC(year, month - 1, day));
    return d.getUTCFullYear() === year && (d.getUTCMonth() + 1) === month && d.getUTCDate() === day;
}

/**
 * Counts inclusive calendar days between two YYYY-MM-DD date strings without timezone shift.
 */
function countInclusiveCalendarDays(startStr, endStr) {
    if (!isValidDateString(startStr) || !isValidDateString(endStr) || endStr < startStr) {
        return 0;
    }
    const [sy, sm, sd] = startStr.split('-').map(Number);
    const [ey, em, ed] = endStr.split('-').map(Number);
    const startUtcDay = Date.UTC(sy, sm - 1, sd);
    const endUtcDay = Date.UTC(ey, em - 1, ed);
    return Math.round((endUtcDay - startUtcDay) / 86400000) + 1;
}

/**
 * Converts a YYYY-MM-DD string or ISO timestamp to local IST YYYY-MM-DD safely.
 * Never shifts literal YYYY-MM-DD dates across timezones.
 */
function formatDateToKolkataYMD(value, fallback = '—') {
    if (!value || typeof value !== 'string') return fallback;
    const trimmed = value.trim();
    if (!trimmed) return fallback;
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms)) return fallback;
    return getKolkataDate(new Date(ms));
}

/**
 * Formats a duration in milliseconds into HH:MM (zero-padded hours & minutes).
 */
function formatDurationHHMM(diffMs) {
    if (!Number.isFinite(diffMs)) return '-';
    const clampedMs = Math.max(0, diffMs);
    const totalMinutes = Math.floor(clampedMs / 60000);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

/**
 * Parses an attendance timestamp into UTC epoch milliseconds.
 * Prefers the authoritative ISO UTC timestamp (`utcTimestamp`), falling back
 * to combining `date` (YYYY-MM-DD in Asia/Kolkata) and `timeString` (12h or 24h).
 */
function parseAttendanceInstantMs({ date, utcTimestamp, timeString }) {
    if (utcTimestamp && typeof utcTimestamp === 'string') {
        const parsed = Date.parse(utcTimestamp);
        if (Number.isFinite(parsed)) {
            return parsed;
        }
    }

    if (!isValidDateString(date) || !timeString || typeof timeString !== 'string') {
        return null;
    }

    const clean = timeString.trim();
    if (!clean || clean === '-' || clean === '—') {
        return null;
    }

    const match = clean.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?$/i);
    if (!match) {
        return null;
    }

    let hour = parseInt(match[1], 10);
    const minute = parseInt(match[2], 10);
    const second = match[3] ? parseInt(match[3], 10) : 0;
    const meridiem = match[4] ? match[4].toLowerCase() : null;

    if (minute < 0 || minute > 59 || second < 0 || second > 59) {
        return null;
    }

    if (meridiem) {
        if (hour < 1 || hour > 12) return null;
        if (meridiem === 'pm' && hour < 12) hour += 12;
        if (meridiem === 'am' && hour === 12) hour = 0;
    } else if (hour < 0 || hour > 23) {
        return null;
    }

    const isoIST = `${date}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}+05:30`;
    const ms = Date.parse(isoIST);
    return Number.isFinite(ms) ? ms : null;
}

/**
 * Calculates working hours for a single attendance record from backend timestamps.
 * Returns { totalWorkingHours: 'HH:MM' | '-', punchInUtc, punchOutUtc, isOnDuty }.
 */
function calculateWorkingHours(attendance, now = new Date()) {
    const empty = {
        totalWorkingHours: '-',
        punchInUtc: null,
        punchOutUtc: null,
        isOnDuty: false
    };

    if (!attendance) {
        return empty;
    }

    const statusLower = (attendance.status || '').toString().trim().toLowerCase();
    if (statusLower === 'absent') {
        return empty;
    }

    const punchInMs = parseAttendanceInstantMs({
        date: attendance.date,
        utcTimestamp: attendance.punch_in_utc,
        timeString: attendance.punch_in_time
    });

    if (punchInMs === null) {
        return empty;
    }

    const punchInUtc = new Date(punchInMs).toISOString();

    let punchOutMs = parseAttendanceInstantMs({
        date: attendance.date,
        utcTimestamp: attendance.punch_out_utc,
        timeString: attendance.punch_out_time
    });

    if (punchOutMs !== null) {
        // Handle cross-midnight shifts on legacy records lacking explicit punch_out_utc
        if (!attendance.punch_out_utc && punchOutMs < punchInMs) {
            punchOutMs += 24 * 60 * 60 * 1000;
        }

        const punchOutUtc = new Date(punchOutMs).toISOString();
        const savedHours = typeof attendance.total_working_hours === 'string' && /^\d{2,}:\d{2}$/.test(attendance.total_working_hours.trim())
            ? attendance.total_working_hours.trim()
            : null;

        return {
            totalWorkingHours: savedHours || formatDurationHHMM(Math.max(0, punchOutMs - punchInMs)),
            punchInUtc,
            punchOutUtc,
            isOnDuty: false
        };
    }

    const nowMs = (now instanceof Date ? now : new Date(now)).getTime();
    const elapsedMs = Number.isFinite(nowMs) ? Math.max(0, nowMs - punchInMs) : 0;

    return {
        totalWorkingHours: formatDurationHHMM(elapsedMs),
        punchInUtc,
        punchOutUtc: null,
        isOnDuty: true
    };
}

/**
 * Formats an authoritative saved DB attendance timestamp in IST (Asia/Kolkata, 12-hour).
 * Never falls back to current system clock (`new Date()`).
 */
function resolveSavedPunchTimeDisplay({ utcTimestamp, timeString, fallback = null } = {}) {
    if (utcTimestamp && typeof utcTimestamp === 'string') {
        const parsedMs = Date.parse(utcTimestamp);
        if (Number.isFinite(parsedMs)) {
            return getKolkataTimeString(new Date(parsedMs));
        }
    }

    if (typeof timeString === 'string') {
        const clean = timeString.trim();
        if (clean && clean !== '-' && clean !== '—') {
            return clean;
        }
    }

    return fallback;
}

/**
 * Normalizes an attendance row so saved punch_in_time / punch_out_time
 * are deterministically rendered from persisted DB timestamps in IST (Asia/Kolkata).
 */
function normalizeAttendanceRecord(record) {
    if (!record) return null;
    return {
        ...record,
        punch_in_time: resolveSavedPunchTimeDisplay({
            utcTimestamp: record.punch_in_utc,
            timeString: record.punch_in_time,
            fallback: record.punch_in_time || null
        }),
        punch_out_time: resolveSavedPunchTimeDisplay({
            utcTimestamp: record.punch_out_utc,
            timeString: record.punch_out_time,
            fallback: record.punch_out_time || null
        })
    };
}

module.exports = {
    getKolkataDate,
    getKolkataTimeString,
    getKolkataHourAndMinute,
    isValidDateString,
    countInclusiveCalendarDays,
    formatDateToKolkataYMD,
    formatDurationHHMM,
    parseAttendanceInstantMs,
    calculateWorkingHours,
    resolveSavedPunchTimeDisplay,
    normalizeAttendanceRecord
};

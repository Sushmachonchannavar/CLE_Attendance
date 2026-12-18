/**
 * Canonical Date Utility for CLE Society Attendance & Location System
 * Timezone: Asia/Kolkata (IST = UTC + 5:30)
 * Format: ISO 8601 YYYY-MM-DD
 */

/**
 * Returns today's date in YYYY-MM-DD format based on Indian Standard Time (Asia/Kolkata).
 * Guarantees standard hyphenated format compatible with HTML5 input min/max across all browsers and OS locales.
 */
export const getTodayDate = () => {
    try {
        return new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Asia/Kolkata',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
        }).format(new Date());
    } catch {
        const now = new Date();
        const utcMs = now.getTime() + (now.getTimezoneOffset() * 60000);
        const istDate = new Date(utcMs + (5.5 * 60 * 60 * 1000));
        const year = istDate.getFullYear();
        const month = String(istDate.getMonth() + 1).padStart(2, '0');
        const day = String(istDate.getDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
    }
};

/**
 * Returns current numeric { year, month, day, iso } strictly in Asia/Kolkata (IST).
 */
export const getTodayPartsIST = () => {
    const iso = getTodayDate();
    const [y, m, d] = iso.split('-').map(Number);
    return { year: y, month: m, day: d, iso };
};

/**
 * Checks if a given date string (YYYY-MM-DD) is in the past compared to today in IST.
 */
export const isPastDate = (dateStr) => {
    if (!dateStr) return false;
    const today = getTodayDate();
    return dateStr < today;
};

/**
 * Formats a duration in milliseconds into HH:MM (zero-padded hours & minutes).
 */
export const formatDurationHHMM = (diffMs) => {
    if (!Number.isFinite(diffMs)) return '-';
    const clampedMs = Math.max(0, diffMs);
    const totalMinutes = Math.floor(clampedMs / 60000);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
};

/**
 * Resolves the display Total Working Hours string ('HH:MM' or '-') for a Daily Roll-Call row
 * using authoritative backend values and backend ISO timestamps (never formatted display strings).
 */
export const resolveRowWorkingHours = (row, effectiveNowMs = Date.now()) => {
    if (!row || row.status === 'absent') {
        return '-';
    }

    if (row.is_on_duty && row.punch_in_utc) {
        const punchInMs = Date.parse(row.punch_in_utc);
        if (Number.isFinite(punchInMs) && Number.isFinite(effectiveNowMs)) {
            return formatDurationHHMM(Math.max(0, effectiveNowMs - punchInMs));
        }
    }

    return row.total_working_hours || '-';
};

/**
 * Formats a saved DB attendance timestamp (`punch_in_utc` / `punch_out_utc`)
 * in Indian Standard Time (Asia/Kolkata, 12-hour format), falling back to the
 * stored time string without ever reading current system clock (`new Date()`).
 */
export const formatSavedPunchTimeIST = (record, field = 'punch_out') => {
    if (!record) return null;

    const utcVal = record[`${field}_utc`];
    if (utcVal && typeof utcVal === 'string') {
        const ms = Date.parse(utcVal);
        if (Number.isFinite(ms)) {
            try {
                return new Intl.DateTimeFormat('en-US', {
                    timeZone: 'Asia/Kolkata',
                    hour: 'numeric',
                    minute: '2-digit',
                    second: '2-digit',
                    hour12: true
                }).format(new Date(ms));
            } catch {
                // Fall back to preformatted backend string below
            }
        }
    }

    const rawTime = record[`${field}_time`];
    if (typeof rawTime === 'string') {
        const clean = rawTime.trim();
        if (clean && clean !== '-' && clean !== '—') {
            return clean;
        }
    }

    return null;
};

/**
 * Validates literal calendar date in YYYY-MM-DD without UTC timezone shifting.
 */
export const isValidYMDDate = (str) => {
    if (!str || typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
    const [y, m, d] = str.split('-').map(Number);
    const check = new Date(Date.UTC(y, m - 1, d));
    return check.getUTCFullYear() === y && check.getUTCMonth() + 1 === m && check.getUTCDate() === d;
};

/**
 * Counts inclusive calendar days between two YYYY-MM-DD strings using pure integer calendar math.
 * Example: 2026-12-10 to 2026-12-10 => 1; 2026-12-10 to 2026-12-12 => 3.
 */
export const countInclusiveODDays = (startStr, endStr) => {
    const start = isValidYMDDate(startStr) ? startStr : null;
    const end = isValidYMDDate(endStr) ? endStr : start;
    if (!start || !end || end < start) return 0;
    const [sy, sm, sd] = start.split('-').map(Number);
    const [ey, em, ed] = end.split('-').map(Number);
    const diffMs = Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd);
    return Math.round(diffMs / 86400000) + 1;
};

/**
 * Formats an ISO timestamp or YYYY-MM-DD string strictly in local IST YYYY-MM-DD without
 * using toISOString().split('T')[0] timezone shifts.
 */
export const formatToISTYMD = (value, fallback = '—') => {
    if (!value || typeof value !== 'string') return fallback;
    const clean = value.trim();
    if (!clean) return fallback;
    if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) return clean;
    const ms = Date.parse(clean);
    if (!Number.isFinite(ms)) return fallback;
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(new Date(ms));
};

/**
 * Parses a YYYY-MM-DD string as local midnight (no UTC offset shift).
 */
export const parseLocalYMDDate = (str) => {
    if (!isValidYMDDate(str)) return null;
    const [y, m, d] = str.split('-').map(Number);
    return new Date(y, m - 1, d);
};

/**
 * Resolves exact OD date display label and inclusive day count from saved DB row.
 */
export const getODDateSummary = (od) => {
    const startDate = od?.start_date || od?.startDate || od?.date || '';
    const endDate = od?.end_date || od?.endDate || startDate;
    const days = Number.isInteger(od?.total_days) && od.total_days > 0
        ? od.total_days
        : countInclusiveODDays(startDate, endDate);
    return {
        startDate,
        endDate,
        days,
        rangeText: !startDate ? '—' : startDate === endDate ? startDate : `${startDate} → ${endDate}`
    };
};

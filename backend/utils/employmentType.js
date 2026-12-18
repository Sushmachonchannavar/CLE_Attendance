const VALID_EMPLOYMENT_TYPES = ['Full-Time', 'Part-Time'];

/**
 * Normalizes and validates employment type input ('Full-Time' or 'Part-Time').
 * Accepts canonical casing or case-insensitive equivalents like 'full-time', 'full time', 'part-time', 'part time'.
 * Returns null if empty/invalid.
 */
function normalizeEmploymentType(rawValue) {
    if (typeof rawValue !== 'string') return null;
    const clean = rawValue.trim().toLowerCase().replace(/[\s_]+/g, '-');
    if (clean === 'full-time' || clean === 'fulltime') return 'Full-Time';
    if (clean === 'part-time' || clean === 'parttime') return 'Part-Time';
    return null;
}

module.exports = {
    VALID_EMPLOYMENT_TYPES,
    normalizeEmploymentType
};

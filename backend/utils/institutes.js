const DEFAULT_INSTITUTES = [
    { id: 1, code: 'DEGREE_COLLEGE', name: "CLE Society's Degree College, Chikodi" },
    { id: 2, code: 'HIGH_SCHOOL', name: "CLE Society's High School" },
    { id: 3, code: 'PU_COLLEGE', name: "CLE Society's PU College" }
];

function getAllInstitutes(db) {
    try {
        const rows = db.prepare('SELECT id, code, name FROM institutes ORDER BY id ASC').all();
        if (rows && rows.length > 0) return rows;
    } catch {
        // Fallback before migration runs
    }
    return DEFAULT_INSTITUTES;
}

function getInstituteById(db, rawInstituteId) {
    if (rawInstituteId === undefined || rawInstituteId === null || rawInstituteId === '') {
        return null;
    }
    const id = Number(rawInstituteId);
    if (!Number.isInteger(id) || id <= 0) {
        return null;
    }
    try {
        const row = db.prepare('SELECT id, code, name FROM institutes WHERE id = ?').get(id);
        return row || null;
    } catch {
        return DEFAULT_INSTITUTES.find((inst) => inst.id === id) || null;
    }
}

/**
 * Resolves a canonical institute ID (1, 2, or 3) from a free-text college name string.
 * Returns null if no CLE Society institute matches.
 */
function resolveInstituteFromText(rawText) {
    if (!rawText || typeof rawText !== 'string') return null;
    const normalized = rawText
        .toLowerCase()
        .replace(/['’.,-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    if (!normalized) return null;

    if (normalized.includes('degree')) {
        return 1;
    }
    if (normalized.includes('high school') || normalized.includes('highschool') || /\bschool\b/.test(normalized)) {
        return 2;
    }
    if (
        normalized.includes('pu college') ||
        normalized.includes('p u college') ||
        normalized.includes('pre university') ||
        /\bpu\b/.test(normalized)
    ) {
        return 3;
    }
    return null;
}

/**
 * Resolves the authoritative institute ID for a staff user row.
 */
function getUserInstituteId(userRow) {
    if (!userRow) return null;
    const explicitId = Number(userRow.institute_id);
    if (Number.isInteger(explicitId) && explicitId > 0) {
        return explicitId;
    }
    return resolveInstituteFromText(userRow.college);
}

/**
 * Resolves and enforces institute-level access scope from req.user.
 * - Admin: full Society-wide access (isScoped: false)
 * - Principal (hoi/principal): strictly scoped to authenticated session's instituteId
 */
function resolveInstituteScope(db, user) {
    const role = (user?.role || '').toString().trim().toLowerCase();

    if (role === 'admin') {
        return {
            authorized: true,
            isAdmin: true,
            isPrincipal: false,
            isScoped: false,
            instituteId: null,
            institute: null
        };
    }

    if (role === 'hoi' || role === 'principal') {
        const institute = getInstituteById(db, user?.instituteId);
        if (!institute) {
            return {
                authorized: false,
                status: 403,
                code: 'INSTITUTE_SELECTION_REQUIRED',
                error: 'Institute selection is required. Please select an institute to continue.'
            };
        }
        return {
            authorized: true,
            isAdmin: false,
            isPrincipal: true,
            isScoped: true,
            instituteId: institute.id,
            institute
        };
    }

    return {
        authorized: false,
        status: 403,
        code: 'FORBIDDEN',
        error: 'Forbidden. Insufficient permissions.'
    };
}

/**
 * Builds a parameterized SQL predicate filtering users belonging to `instituteId`.
 * Matches explicit `institute_id` first, plus legacy rows with `institute_id IS NULL`
 * whose `college` string resolves unambiguously to that institute.
 */
function buildInstituteUserCondition(alias, instituteId) {
    const prefix = alias ? `${alias}.` : '';
    const id = Number(instituteId);

    if (id === 1) {
        return {
            clause: `(${prefix}institute_id = ? OR (${prefix}institute_id IS NULL AND LOWER(COALESCE(${prefix}college, '')) LIKE '%degree%'))`,
            params: [1]
        };
    }
    if (id === 2) {
        return {
            clause: `(${prefix}institute_id = ? OR (${prefix}institute_id IS NULL AND LOWER(COALESCE(${prefix}college, '')) LIKE '%school%'))`,
            params: [2]
        };
    }
    if (id === 3) {
        return {
            clause: `(${prefix}institute_id = ? OR (${prefix}institute_id IS NULL AND (LOWER(COALESCE(${prefix}college, '')) LIKE '%pu college%' OR LOWER(COALESCE(${prefix}college, '')) LIKE '%p.u%' OR LOWER(COALESCE(${prefix}college, '')) LIKE '%pre-university%')))`,
            params: [3]
        };
    }

    return {
        clause: `${prefix}institute_id = ?`,
        params: [id]
    };
}

module.exports = {
    DEFAULT_INSTITUTES,
    getAllInstitutes,
    getInstituteById,
    resolveInstituteFromText,
    getUserInstituteId,
    resolveInstituteScope,
    buildInstituteUserCondition
};

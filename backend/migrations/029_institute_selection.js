const { DEFAULT_INSTITUTES, resolveInstituteFromText } = require('../utils/institutes');

module.exports = {
    version: 29,
    name: 'institute_selection',
    up: (db) => {
        console.log('[MIGRATION 029] Setting up institutes table, staff institute_id, and session selected_institute_id...');

        db.transaction(() => {
            db.exec(`
                CREATE TABLE IF NOT EXISTS institutes (
                    id INTEGER PRIMARY KEY,
                    code TEXT UNIQUE NOT NULL,
                    name TEXT UNIQUE NOT NULL,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                )
            `);

            const upsertInst = db.prepare(`
                INSERT INTO institutes (id, code, name)
                VALUES (?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    code = excluded.code,
                    name = excluded.name
            `);
            for (const inst of DEFAULT_INSTITUTES) {
                upsertInst.run(inst.id, inst.code, inst.name);
            }

            // Add institute_id to users table if not present
            const userCols = db.prepare('PRAGMA table_info(users)').all();
            if (!userCols.some((c) => c.name === 'institute_id')) {
                db.exec('ALTER TABLE users ADD COLUMN institute_id INTEGER REFERENCES institutes(id)');
            }

            // Add selected_institute_id to user_sessions table if not present
            const sessCols = db.prepare('PRAGMA table_info(user_sessions)').all();
            if (!sessCols.some((c) => c.name === 'selected_institute_id')) {
                db.exec('ALTER TABLE user_sessions ADD COLUMN selected_institute_id INTEGER REFERENCES institutes(id)');
            }

            // Non-destructively map existing staff users whose college matches a CLE institute
            const unmappedUsers = db.prepare(`
                SELECT id, role, college
                FROM users
                WHERE institute_id IS NULL AND LOWER(role) = 'staff' AND college IS NOT NULL
            `).all();

            const updateUserInst = db.prepare('UPDATE users SET institute_id = ? WHERE id = ?');
            for (const u of unmappedUsers) {
                const matchedId = resolveInstituteFromText(u.college);
                if (matchedId) {
                    updateUserInst.run(matchedId, u.id);
                }
            }
        })();

        console.log('[MIGRATION 029] Institute schema and staff mapping completed.');
    }
};

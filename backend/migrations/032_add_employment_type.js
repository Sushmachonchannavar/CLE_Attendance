module.exports = {
    version: 32,
    name: 'add_employment_type',
    up: (db) => {
        console.log('[MIGRATION 032] Adding employment_type column to users table...');

        db.transaction(() => {
            const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
            if (!cols.includes('employment_type')) {
                db.exec('ALTER TABLE users ADD COLUMN employment_type TEXT DEFAULT NULL');
            }
        })();

        console.log('[MIGRATION 032] users.employment_type column ready.');
    }
};

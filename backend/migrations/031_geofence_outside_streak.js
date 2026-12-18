module.exports = {
    version: 31,
    name: 'geofence_outside_streak',
    up: (db) => {
        console.log('[MIGRATION 031] Adding outside_streak column to employee_locations...');

        db.transaction(() => {
            const cols = db.prepare('PRAGMA table_info(employee_locations)').all().map((c) => c.name);
            if (!cols.includes('outside_streak')) {
                db.exec('ALTER TABLE employee_locations ADD COLUMN outside_streak INTEGER NOT NULL DEFAULT 0');
            }
        })();

        console.log('[MIGRATION 031] employee_locations.outside_streak ready.');
    }
};

module.exports = {
    version: 28,
    name: 'add_total_working_hours',
    up: (db) => {
        const cols = db.prepare("PRAGMA table_info(attendance)").all();
        const hasTotalWorkingHours = cols.some((c) => c.name === 'total_working_hours');

        if (!hasTotalWorkingHours) {
            console.log('[MIGRATION 028] Adding total_working_hours column to attendance table...');
            db.exec('ALTER TABLE attendance ADD COLUMN total_working_hours TEXT');
        } else {
            console.log('[MIGRATION 028] total_working_hours column already exists.');
        }
    }
};

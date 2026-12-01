const fs = require('fs');
const {
    resolveSafeDiskPath,
    getContentTypeForExt,
    sanitizeDownloadFilename,
    computeSha256
} = require('../utils/odStorage');

module.exports = {
    version: 26,
    name: 'od_supporting_documents',
    up: (db) => {
        const cols = db.prepare('PRAGMA table_info(od_requests)').all().map((c) => c.name);
        if (!cols.includes('document_mime')) {
            db.exec('ALTER TABLE od_requests ADD COLUMN document_mime TEXT');
        }
        if (!cols.includes('document_size')) {
            db.exec('ALTER TABLE od_requests ADD COLUMN document_size INTEGER');
        }

        db.exec(`
            CREATE TABLE IF NOT EXISTS od_documents (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                od_id INTEGER NOT NULL UNIQUE,
                user_id INTEGER NOT NULL,
                original_name TEXT NOT NULL,
                mime_type TEXT NOT NULL,
                file_size INTEGER NOT NULL,
                sha256 TEXT,
                storage_filename TEXT,
                file_data BLOB NOT NULL,
                created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
                FOREIGN KEY (od_id) REFERENCES od_requests(id) ON DELETE CASCADE,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_od_documents_user ON od_documents(user_id);
        `);

        // Safely backfill any existing disk-based OD attachments without modifying or deleting OD rows
        const existingWithDocs = db.prepare(`
            SELECT id, user_id, document_name, document_path, uploaded_at
            FROM od_requests
            WHERE document_path IS NOT NULL AND TRIM(document_path) != ''
        `).all();

        const insertDoc = db.prepare(`
            INSERT OR IGNORE INTO od_documents
            (od_id, user_id, original_name, mime_type, file_size, sha256, storage_filename, file_data, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const updateMeta = db.prepare(`
            UPDATE od_requests
            SET document_mime = COALESCE(document_mime, ?),
                document_size = COALESCE(document_size, ?)
            WHERE id = ?
        `);

        for (const row of existingWithDocs) {
            const diskPath = resolveSafeDiskPath(row.document_path);
            if (!diskPath || !fs.existsSync(diskPath)) continue;
            try {
                const buffer = fs.readFileSync(diskPath);
                if (!buffer || buffer.length === 0) continue;
                const safeName = sanitizeDownloadFilename(row.document_name || row.document_path, `od-document-${row.id}`);
                const mime = getContentTypeForExt(safeName);
                const sha = computeSha256(buffer);
                insertDoc.run(
                    row.id,
                    row.user_id,
                    safeName,
                    mime,
                    buffer.length,
                    sha,
                    row.document_path,
                    buffer,
                    row.uploaded_at || new Date().toISOString()
                );
                updateMeta.run(mime, buffer.length, row.id);
            } catch (e) {
                console.warn(`[MIGRATION 026] Skipping disk backfill for OD #${row.id}: ${e.message}`);
            }
        }
    }
};

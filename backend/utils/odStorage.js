const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_OD_FILE_SIZE_MB = parseInt(process.env.MAX_OD_FILE_SIZE_MB || '10', 10);
const MAX_OD_FILE_SIZE_BYTES = MAX_OD_FILE_SIZE_MB * 1024 * 1024;

const ALLOWED_MIME_TYPES = ['application/pdf', 'image/jpeg', 'image/png', 'image/jpg'];
const ALLOWED_EXTENSIONS = ['.pdf', '.jpg', '.jpeg', '.png'];

/**
 * Resolves permanent disk storage directory for OD supporting documents.
 * Uses explicit UPLOAD_DIR if configured; otherwise colocates next to persistent
 * DATABASE_PATH / DB_FILE when provided (e.g., Render Persistent Disk at /var/data).
 */
function resolveUploadDir() {
    if (process.env.UPLOAD_DIR && typeof process.env.UPLOAD_DIR === 'string' && process.env.UPLOAD_DIR.trim() !== '') {
        return path.resolve(process.env.UPLOAD_DIR.trim());
    }
    const dbEnv = process.env.DATABASE_PATH || process.env.DB_FILE;
    if (dbEnv && typeof dbEnv === 'string' && path.isAbsolute(dbEnv.trim())) {
        return path.join(path.dirname(path.normalize(dbEnv.trim())), 'uploads', 'od-documents');
    }
    return path.resolve(__dirname, '../uploads/od-documents');
}

function resolveSafeDiskPath(storageFilename) {
    if (!storageFilename || typeof storageFilename !== 'string') return null;
    const uploadDir = resolveUploadDir();
    const safeName = path.basename(storageFilename);
    if (!safeName || safeName !== storageFilename) return null;
    const resolved = path.resolve(uploadDir, safeName);
    if (!resolved.startsWith(uploadDir + path.sep) && resolved !== uploadDir) {
        return null;
    }
    return resolved;
}

function getContentTypeForExt(extOrName, fallbackMime) {
    const ext = path.extname(extOrName || '').toLowerCase();
    if (ext === '.pdf') return 'application/pdf';
    if (ext === '.png') return 'image/png';
    if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
    if (fallbackMime && ALLOWED_MIME_TYPES.includes(fallbackMime)) {
        return fallbackMime === 'image/jpg' ? 'image/jpeg' : fallbackMime;
    }
    return 'application/octet-stream';
}

function sanitizeDownloadFilename(name, fallback = 'od-supporting-document') {
    if (!name || typeof name !== 'string') return fallback;
    const cleaned = path.basename(name).replace(/[\r\n\0"\\]/g, '_').trim();
    return cleaned || fallback;
}

/**
 * Validates file header magic bytes to ensure extension/MIME match genuine JPG, PNG, or PDF data.
 */
function validateMagicBytes(buffer, ext, mimeType) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        return { valid: false, reason: 'Uploaded file is empty.' };
    }
    const normalizedExt = (ext || '').toLowerCase();
    const normalizedMime = (mimeType || '').toLowerCase();

    if (normalizedExt === '.pdf' || normalizedMime === 'application/pdf') {
        const isPdf = buffer.length >= 4 &&
            buffer[0] === 0x25 && // %
            buffer[1] === 0x50 && // P
            buffer[2] === 0x44 && // D
            buffer[3] === 0x46;   // F
        return isPdf
            ? { valid: true }
            : { valid: false, reason: 'File content does not match a valid PDF document.' };
    }

    if (normalizedExt === '.png' || normalizedMime === 'image/png') {
        const isPng = buffer.length >= 8 &&
            buffer[0] === 0x89 &&
            buffer[1] === 0x50 &&
            buffer[2] === 0x4E &&
            buffer[3] === 0x47 &&
            buffer[4] === 0x0D &&
            buffer[5] === 0x0A &&
            buffer[6] === 0x1A &&
            buffer[7] === 0x0A;
        return isPng
            ? { valid: true }
            : { valid: false, reason: 'File content does not match a valid PNG image.' };
    }

    if (normalizedExt === '.jpg' || normalizedExt === '.jpeg' || normalizedMime === 'image/jpeg' || normalizedMime === 'image/jpg') {
        const isJpeg = buffer.length >= 3 &&
            buffer[0] === 0xFF &&
            buffer[1] === 0xD8 &&
            buffer[2] === 0xFF;
        return isJpeg
            ? { valid: true }
            : { valid: false, reason: 'File content does not match a valid JPG/JPEG image.' };
    }

    return { valid: false, reason: 'Invalid file type. Only PDF, JPG, JPEG, and PNG files are allowed.' };
}

function computeSha256(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * Loads an OD document permanently stored in SQLite (`od_documents`) or on persistent disk.
 * Automatically heals/rehydrates the complementary layer when found in one layer so attachments
 * survive ephemeral container resets, logouts, approvals/rejections, and redeployments.
 */
function readStoredODDocument(db, od) {
    if (!db || !od) return null;

    const dbDoc = db.prepare(`
        SELECT id, od_id, user_id, original_name, mime_type, file_size, storage_filename, file_data
        FROM od_documents
        WHERE od_id = ? AND user_id = ?
        LIMIT 1
    `).get(od.id, od.user_id);

    const diskPath = resolveSafeDiskPath(od.document_path);
    const hasDiskFile = Boolean(diskPath && fs.existsSync(diskPath));

    if (dbDoc && Buffer.isBuffer(dbDoc.file_data) && dbDoc.file_data.length > 0) {
        // Rehydrate disk file if filesystem reset across redeploy
        if (diskPath && !hasDiskFile) {
            try {
                fs.mkdirSync(path.dirname(diskPath), { recursive: true });
                fs.writeFileSync(diskPath, dbDoc.file_data);
            } catch (e) {
                console.warn('[OD STORAGE] Could not rehydrate disk copy:', e.message);
            }
        }
        const filename = sanitizeDownloadFilename(dbDoc.original_name || od.document_name, `od-document-${od.id}`);
        const mimeType = getContentTypeForExt(filename, dbDoc.mime_type || od.document_mime);
        return {
            buffer: dbDoc.file_data,
            filename,
            mimeType,
            fileSize: dbDoc.file_size || dbDoc.file_data.length
        };
    }

    if (hasDiskFile) {
        const buffer = fs.readFileSync(diskPath);
        const filename = sanitizeDownloadFilename(od.document_name || path.basename(diskPath), `od-document-${od.id}`);
        const mimeType = getContentTypeForExt(filename, od.document_mime);
        // Backfill persistent SQLite copy so future redeploys preserve it even on ephemeral disks
        try {
            db.prepare(`
                INSERT OR IGNORE INTO od_documents (od_id, user_id, original_name, mime_type, file_size, sha256, storage_filename, file_data)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            `).run(od.id, od.user_id, filename, mimeType, buffer.length, computeSha256(buffer), od.document_path, buffer);
        } catch (e) {
            console.warn('[OD STORAGE] Could not backfill SQLite copy:', e.message);
        }
        return {
            buffer,
            filename,
            mimeType,
            fileSize: buffer.length
        };
    }

    return null;
}

module.exports = {
    MAX_OD_FILE_SIZE_MB,
    MAX_OD_FILE_SIZE_BYTES,
    ALLOWED_MIME_TYPES,
    ALLOWED_EXTENSIONS,
    resolveUploadDir,
    resolveSafeDiskPath,
    getContentTypeForExt,
    sanitizeDownloadFilename,
    validateMagicBytes,
    computeSha256,
    readStoredODDocument
};

const crypto = require('crypto');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const {
    MAX_OD_FILE_SIZE_MB,
    MAX_OD_FILE_SIZE_BYTES,
    ALLOWED_MIME_TYPES,
    ALLOWED_EXTENSIONS,
    resolveUploadDir
} = require('../utils/odStorage');

// Configure permanent storage destination and collision-free filename
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        const uploadPath = resolveUploadDir();
        fs.mkdirSync(uploadPath, { recursive: true });
        cb(null, uploadPath);
    },
    filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + '-' + crypto.randomUUID();
        const ext = path.extname(file.originalname).toLowerCase();
        cb(null, 'od-' + uniqueSuffix + ext);
    }
});

// File filter to restrict uploads to PDF, JPG, JPEG, and PNG
const fileFilter = (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const mime = (file.mimetype || '').toLowerCase();

    const isMimeValid = ALLOWED_MIME_TYPES.includes(mime);
    const isExtValid = ALLOWED_EXTENSIONS.includes(ext);

    if (!isMimeValid || !isExtValid) {
        return cb(new Error('Invalid file type. Only PDF, JPG, JPEG, and PNG files are allowed.'), false);
    }

    cb(null, true);
};

// Initialize multer instance with bounded file size validation
const upload = multer({
    storage: storage,
    fileFilter: fileFilter,
    limits: {
        fileSize: MAX_OD_FILE_SIZE_BYTES
    }
});

const singleUpload = upload.single('document');

// Wrapper middleware to gracefully handle Multer/Validation errors and return JSON
const uploadMiddleware = (req, res, next) => {
    singleUpload(req, res, (err) => {
        if (err) {
            console.error('File upload error:', err.message);
            if (err instanceof multer.MulterError) {
                if (err.code === 'LIMIT_FILE_SIZE') {
                    return res.status(400).json({ error: `File size too large. Maximum limit is ${MAX_OD_FILE_SIZE_MB} MB.` });
                }
                return res.status(400).json({ error: `File upload helper error: ${err.message}` });
            }
            return res.status(400).json({ error: err.message });
        }
        next();
    });
};

module.exports = uploadMiddleware;

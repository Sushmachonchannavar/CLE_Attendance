import React, { useEffect, useState, useCallback } from 'react';
import { FileText, Eye, Download, ExternalLink, X, Paperclip } from 'lucide-react';
import api from '../utils/api';

/**
 * Fetches an authenticated OD attachment for inline preview via blob URL.
 */
export async function fetchODAttachmentPreview(odId, documentName) {
    const res = await api.get(`/requests/od/view/${odId}`, { responseType: 'blob' });
    const contentType = res.headers['content-type'] || 'application/octet-stream';
    const blobUrl = window.URL.createObjectURL(new Blob([res.data], { type: contentType }));
    return {
        id: odId,
        name: documentName || `od-document-${odId}`,
        url: blobUrl,
        type: contentType,
        loading: false
    };
}

/**
 * Triggers an authenticated download for an OD attachment.
 */
export async function downloadODAttachment(odId, documentName) {
    const res = await api.get(`/requests/od/download/${odId}`, { responseType: 'blob' });
    const contentType = res.headers['content-type'] || 'application/octet-stream';
    const blobUrl = window.URL.createObjectURL(new Blob([res.data], { type: contentType }));
    const link = document.createElement('a');
    link.href = blobUrl;
    link.setAttribute('download', documentName || `od-document-${odId}`);
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => window.URL.revokeObjectURL(blobUrl), 10000);
}

/**
 * Compact View Attachment + Download action controls for OD tables & report rows.
 */
export const ODAttachmentActions = ({
    odId,
    documentName,
    hasAttachment,
    onView,
    onDownload,
    testIdPrefix = 'od'
}) => {
    if (!hasAttachment) {
        return <span className="text-xs text-slate-400">—</span>;
    }

    return (
        <div className="inline-flex items-center gap-1.5 flex-wrap">
            <button
                type="button"
                data-testid={`${testIdPrefix}-view-attachment-${odId}`}
                onClick={() => onView(odId, documentName)}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-bold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-lg transition cursor-pointer whitespace-nowrap"
                title={documentName ? `View Attachment: ${documentName}` : 'View Attachment'}
            >
                <Eye className="w-3.5 h-3.5 shrink-0" />
                <span>View Attachment</span>
            </button>
            <button
                type="button"
                data-testid={`${testIdPrefix}-download-attachment-${odId}`}
                onClick={() => onDownload(odId, documentName)}
                className="inline-flex items-center gap-1 px-2 py-1 text-xs font-bold text-slate-700 bg-white hover:bg-slate-100 border border-slate-200 rounded-lg transition cursor-pointer whitespace-nowrap"
                title={documentName ? `Download ${documentName}` : 'Download Attachment'}
            >
                <Download className="w-3.5 h-3.5 shrink-0" />
            </button>
        </div>
    );
};

/**
 * Shared In-App Document Preview Modal supporting PDF, JPG, JPEG, and PNG attachments.
 */
const ODAttachmentModal = ({ previewDoc, onClose, onDownload }) => {
    useEffect(() => {
        if (!previewDoc) return;
        const onKey = (e) => {
            if (e.key === 'Escape') {
                e.stopPropagation();
                onClose();
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [previewDoc, onClose]);

    if (!previewDoc) return null;

    const isImage = previewDoc.type?.startsWith('image/');
    const isPdf = previewDoc.type === 'application/pdf';

    return (
        <div
            data-testid="od-attachment-preview-modal"
            className="fixed inset-0 z-[60] flex items-center justify-center p-3 sm:p-5 bg-slate-950/75 backdrop-blur-sm animate-in fade-in duration-150"
            onClick={onClose}
        >
            <div
                className="relative bg-white rounded-3xl shadow-2xl w-full max-w-4xl max-h-[92vh] flex flex-col overflow-hidden border border-slate-100"
                onClick={(e) => e.stopPropagation()}
            >
                <div className="flex items-center justify-between px-5 sm:px-6 py-4 border-b border-slate-100 bg-slate-50/90">
                    <div className="flex items-center gap-3 overflow-hidden">
                        <div className="w-10 h-10 rounded-2xl bg-blue-50 text-blue-600 flex items-center justify-center shrink-0">
                            <Paperclip className="w-5 h-5" />
                        </div>
                        <div className="overflow-hidden">
                            <h4 className="text-sm font-bold text-slate-800 truncate" title={previewDoc.name}>
                                {previewDoc.name || 'Supporting Document'}
                            </h4>
                            <span className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider block">
                                OD Supporting Document Preview
                            </span>
                        </div>
                    </div>

                    <div className="flex items-center gap-2">
                        {previewDoc.url && (
                            <>
                                <a
                                    href={previewDoc.url}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    data-testid="od-attachment-modal-newtab"
                                    className="px-3 py-1.5 text-xs font-bold text-slate-700 bg-white hover:bg-slate-100 border border-slate-200 rounded-xl transition flex items-center gap-1.5 shadow-sm"
                                    title="Open in new browser tab"
                                >
                                    <ExternalLink className="w-3.5 h-3.5 text-blue-600" />
                                    <span className="hidden sm:inline">New Tab</span>
                                </a>
                                <button
                                    type="button"
                                    data-testid="od-attachment-modal-download"
                                    onClick={() => onDownload(previewDoc.id, previewDoc.name)}
                                    className="px-3 py-1.5 text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 rounded-xl transition flex items-center gap-1.5 shadow-sm cursor-pointer"
                                    title="Download Document"
                                >
                                    <Download className="w-3.5 h-3.5" />
                                    <span className="hidden sm:inline">Download</span>
                                </button>
                            </>
                        )}
                        <button
                            type="button"
                            data-testid="od-attachment-modal-close"
                            onClick={onClose}
                            className="p-2 text-slate-400 hover:text-slate-700 hover:bg-slate-200/60 rounded-xl transition cursor-pointer"
                            aria-label="Close preview"
                            title="Close"
                        >
                            <X className="w-5 h-5" />
                        </button>
                    </div>
                </div>

                <div className="flex-1 bg-slate-100/80 p-3 sm:p-5 flex items-center justify-center overflow-auto min-h-[380px] sm:min-h-[500px]">
                    {previewDoc.loading ? (
                        <div className="flex flex-col items-center gap-3 text-slate-500">
                            <div className="animate-spin rounded-full h-10 w-10 border-4 border-blue-600 border-t-transparent" />
                            <p className="text-xs font-bold text-slate-600">Loading document securely...</p>
                        </div>
                    ) : previewDoc.url ? (
                        isImage ? (
                            <img
                                data-testid="od-attachment-preview-image"
                                src={previewDoc.url}
                                alt={previewDoc.name}
                                className="max-w-full max-h-[75vh] object-contain rounded-xl shadow-md border border-slate-200 bg-white"
                            />
                        ) : isPdf ? (
                            <iframe
                                data-testid="od-attachment-preview-pdf"
                                src={previewDoc.url}
                                title={previewDoc.name || 'Document Preview'}
                                className="w-full h-[65vh] sm:h-[75vh] rounded-xl border border-slate-200 bg-white shadow-inner"
                            />
                        ) : (
                            <div className="text-center p-8 bg-white rounded-2xl border border-slate-200 max-w-sm shadow-sm">
                                <FileText className="w-12 h-12 text-blue-600 mx-auto mb-3" />
                                <p className="text-sm font-bold text-slate-800 mb-1 truncate">{previewDoc.name}</p>
                                <p className="text-xs text-slate-500 mb-4">Preview is not supported for this file format.</p>
                                <button
                                    type="button"
                                    onClick={() => onDownload(previewDoc.id, previewDoc.name)}
                                    className="px-4 py-2 text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 rounded-xl transition cursor-pointer"
                                >
                                    Download Document
                                </button>
                            </div>
                        )
                    ) : (
                        <p className="text-xs text-rose-500 font-bold">Failed to load preview.</p>
                    )}
                </div>
            </div>
        </div>
    );
};

export function useODAttachmentViewer() {
    const [previewDoc, setPreviewDoc] = useState(null);

    const openAttachment = useCallback(async (odId, documentName) => {
        setPreviewDoc({ id: odId, name: documentName || `od-document-${odId}`, url: null, type: null, loading: true });
        try {
            const loaded = await fetchODAttachmentPreview(odId, documentName);
            setPreviewDoc(loaded);
        } catch (err) {
            console.error('Failed to view document:', err);
            const msg = err.response?.data?.error || 'Document could not be loaded from server.';
            alert(`Failed to view document: ${msg}`);
            setPreviewDoc(null);
        }
    }, []);

    const closeAttachment = useCallback(() => {
        setPreviewDoc((prev) => {
            if (prev?.url) {
                window.URL.revokeObjectURL(prev.url);
            }
            return null;
        });
    }, []);

    const downloadAttachment = useCallback(async (odId, documentName) => {
        try {
            await downloadODAttachment(odId, documentName);
        } catch (err) {
            console.error('Failed to download document:', err);
            const msg = err.response?.data?.error || 'Failed to download document.';
            alert(msg);
        }
    }, []);

    return { previewDoc, openAttachment, closeAttachment, downloadAttachment };
}

export default ODAttachmentModal;

import React, { useState, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import Layout from '../components/Layout';
import ODAttachmentModal, { ODAttachmentActions, useODAttachmentViewer } from '../components/ODAttachmentModal';
import api from '../utils/api';
import { useAuth } from '../context/AuthContext';
import { getODDateSummary, parseLocalYMDDate } from '../utils/date';
import { getInstituteNameById } from '../utils/institutes';
import { FileText, CheckCircle, XCircle, Trash2, Calendar, Landmark, ArrowLeftRight } from 'lucide-react';

const ODRequests = () => {
    const { user } = useAuth();
    const userRole = user?.role?.toLowerCase();
    const isPrincipal = userRole === 'hoi' || userRole === 'principal';
    const activeInstituteName = isPrincipal
        ? (user?.selectedInstitute?.name || getInstituteNameById(user?.instituteId))
        : null;
    const [ods, setOds] = useState([]);
    const [loading, setLoading] = useState(false);
    const [activeRoleFilter, setActiveRoleFilter] = useState('STAFF');
    const [actionLoading, setActionLoading] = useState({});
    const { previewDoc, openAttachment, closeAttachment, downloadAttachment } = useODAttachmentViewer();

    const fetchOds = useCallback(async () => {
        if (isPrincipal && !user?.instituteId) return;
        setLoading(true);
        try {
            const res = await api.get(`/requests/od/all?role=${activeRoleFilter}`);
            setOds(res.data || []);
        } catch (err) {
            console.error('Failed to fetch ODs', err);
            setOds([]);
        } finally {
            setLoading(false);
        }
    }, [activeRoleFilter, isPrincipal, user?.instituteId]);

    useEffect(() => {
        fetchOds();
    }, [fetchOds]);

    const updateOdStatus = async (id, status) => {
        if (actionLoading[`od-${id}`]) return;
        const target = ods.find(o => o.id === id || String(o.id) === String(id));
        const currentStatus = (target?.status || 'pending').toLowerCase().trim();
        if (currentStatus !== 'pending') return;

        if (status === 'approved') {
            const confirmed = window.confirm('Are you sure you want to approve this OD request?');
            if (!confirmed) return;
        }

        setActionLoading(prev => ({ ...prev, [`od-${id}`]: true }));
        // Optimistically update status immediately so Approve/Reject buttons hide at once
        setOds(prev => prev.map(o => (o.id === id || String(o.id) === String(id)) ? { ...o, status } : o));
        try {
            await api.put(`/requests/od/${id}`, { status });
            // Background sync
            const res = await api.get(`/requests/od/all?role=${activeRoleFilter}`);
            setOds(res.data || []);
        } catch (err) {
            const errorMessage = err.response?.data?.error || err.message || 'Failed to update OD status';
            alert(`Error: ${errorMessage}`);
            console.error('OD update error:', err);
            fetchOds();
        } finally {
            setActionLoading(prev => ({ ...prev, [`od-${id}`]: false }));
        }
    };

    const handleDeleteRequest = async (id, date) => {
        const applyDate = parseLocalYMDDate(date) || new Date(date);
        const oneMonthAgo = new Date();
        oneMonthAgo.setMonth(oneMonthAgo.getMonth() - 1);

        if (applyDate > oneMonthAgo) {
            alert('Admin/Principal can only clear applications older than 1 month');
            return;
        }

        if (!window.confirm('Are you sure you want to clear this application?')) return;

        try {
            await api.delete(`/requests/od/${id}`);
            alert('Application cleared!');
            fetchOds();
        } catch (err) {
            alert(`Error: ${err.response?.data?.error || err.message}`);
        }
    };

    const getStatusBadgeClass = (status) => {
        switch (status?.toLowerCase()) {
            case 'approved': return 'bg-emerald-50 text-emerald-700 border-emerald-200';
            case 'rejected': return 'bg-rose-50 text-rose-700 border-rose-200';
            default: return 'bg-amber-50 text-amber-700 border-amber-200';
        }
    };

    return (
        <Layout>
            {/* Header Banner */}
            <div className="mb-6 p-6 sm:p-8 rounded-3xl bg-gradient-to-r from-blue-900 via-blue-800 to-slate-900 text-white shadow-xl shadow-blue-950/20 border border-blue-700/30 relative overflow-hidden">
                <div className="relative z-10 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                    <div>
                        <div className="flex items-center gap-2 mb-2 flex-wrap">
                            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-blue-500/20 text-blue-200 border border-blue-400/30">
                                <FileText className="w-3.5 h-3.5" />
                                {isPrincipal ? 'Staff OD Verification' : 'Administrative Verification'}
                            </span>
                            {isPrincipal && activeInstituteName && (
                                <span data-testid="ods-active-institute" className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-cyan-500/20 text-cyan-200 border border-cyan-400/30">
                                    <Landmark className="w-3.5 h-3.5" />
                                    {activeInstituteName}
                                </span>
                            )}
                        </div>
                        <h2 className="text-2xl sm:text-3xl font-extrabold tracking-tight">
                            {isPrincipal ? 'Staff OD Requests' : 'OD Requests Management'}
                        </h2>
                        <p className="text-blue-200/90 text-xs sm:text-sm mt-1">
                            {isPrincipal ? 'Review and authorize faculty and staff official duty submissions' : 'Review, authorize, reject, or archive official duty submissions'}
                        </p>
                    </div>
                    {isPrincipal && (
                        <Link
                            to="/select-institute"
                            className="self-start sm:self-auto px-3.5 py-2 bg-cyan-500/20 hover:bg-cyan-500/30 rounded-2xl border border-cyan-300/30 text-cyan-100 text-xs font-bold flex items-center gap-2 transition-all"
                        >
                            <ArrowLeftRight className="w-4 h-4 text-cyan-300" />
                            <span>Change Institute</span>
                        </Link>
                    )}
                </div>
            </div>

            {/* Role Filter Tabs - Admin Only */}
            {!isPrincipal && (
                <div className="mb-6 bg-white p-1.5 rounded-2xl border border-slate-200 inline-flex shadow-sm">
                    <button
                        onClick={() => setActiveRoleFilter('STAFF')}
                        className={`py-2.5 px-6 font-bold text-xs rounded-xl transition-all duration-200 ${
                            activeRoleFilter === 'STAFF'
                                ? 'bg-blue-600 text-white shadow-md shadow-blue-600/30'
                                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                        }`}
                    >
                        Faculty & Staff ODs
                    </button>
                    <button
                        onClick={() => setActiveRoleFilter('PRINCIPAL')}
                        className={`py-2.5 px-6 font-bold text-xs rounded-xl transition-all duration-200 ${
                            activeRoleFilter === 'PRINCIPAL'
                                ? 'bg-blue-600 text-white shadow-md shadow-blue-600/30'
                                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                        }`}
                    >
                        Principal / HOI ODs
                    </button>
                </div>
            )}

            {/* Main Request Container */}
            <div className="bg-white rounded-3xl shadow-sm border border-slate-200/80 p-5 sm:p-7">
                {loading ? (
                    <div className="flex justify-center items-center py-16">
                        <div className="animate-spin rounded-full h-8 w-8 border-3 border-blue-600 border-t-transparent mr-3" />
                        <span className="text-slate-600 font-semibold text-sm">Retrieving OD applications...</span>
                    </div>
                ) : ods.length === 0 ? (
                    <div className="text-center py-16 text-slate-400">
                        <FileText className="w-12 h-12 mx-auto mb-3 opacity-30 text-slate-500" />
                        <p className="font-semibold text-slate-600">No OD requests found for this category.</p>
                    </div>
                ) : (
                    <div className="space-y-4">
                        {ods.map((o) => {
                            const isPending = !o.status || o.status.toString().toLowerCase().trim() === 'pending';
                            const isActing = !!actionLoading[`od-${o.id}`];
                            const dateSummary = getODDateSummary(o);
                            return (
                            <div
                                key={o.id}
                                data-testid={`od-row-${o.id}`}
                                className="p-5 sm:p-6 border border-slate-200/80 bg-slate-50/60 rounded-2xl hover:bg-white hover:border-slate-300 transition-all duration-150 flex flex-col md:flex-row justify-between items-start md:items-center gap-5 shadow-sm"
                            >
                                <div className="flex-1 space-y-2">
                                    <div className="flex flex-wrap items-center gap-2.5">
                                        <span className="font-bold text-base text-slate-900">{o.name}</span>
                                        <span className="text-xs font-semibold px-2.5 py-0.5 bg-blue-50 text-blue-700 border border-blue-100 rounded-full">
                                            {o.department || 'Academic'}
                                        </span>
                                    </div>

                                    <div className="flex flex-wrap items-center gap-3 text-xs text-slate-600">
                                        <div className="flex items-center gap-1.5 font-medium">
                                            <Calendar className="w-3.5 h-3.5 text-slate-400" />
                                            <span>
                                                Dates: <strong>{dateSummary.rangeText}</strong>{' '}
                                                <span className="ml-1 px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200 text-[10px] font-bold">
                                                    {dateSummary.days} {dateSummary.days === 1 ? 'Day' : 'Days'}
                                                </span>
                                            </span>
                                        </div>
                                        <span>•</span>
                                        <div className="font-medium">
                                            <span>Location: <strong>{o.place}</strong></span>
                                        </div>
                                    </div>

                                    <div className="text-xs text-slate-700 italic bg-white p-3.5 rounded-xl border border-slate-200/70 max-w-2xl leading-relaxed">
                                        "{o.purpose}"
                                    </div>

                                    {/* Document preview card */}
                                    {(o.has_attachment || o.document_path || o.document_name) && (
                                        <div className="p-3 bg-white border border-slate-200 rounded-xl flex items-center justify-between gap-4 max-w-lg flex-wrap">
                                            <div className="flex items-center gap-2.5 overflow-hidden min-w-0">
                                                <FileText className="w-6 h-6 text-blue-600 shrink-0" />
                                                <div className="overflow-hidden">
                                                    <p className="text-xs font-bold text-slate-800 truncate" title={o.document_name}>
                                                        {o.document_name || `od-document-${o.id}`}
                                                    </p>
                                                    <p className="text-[10px] text-slate-400">
                                                        Uploaded: {o.uploaded_at ? new Date(o.uploaded_at).toLocaleDateString() : 'N/A'}
                                                    </p>
                                                </div>
                                            </div>
                                            <ODAttachmentActions
                                                odId={o.id}
                                                documentName={o.document_name}
                                                hasAttachment={true}
                                                onView={openAttachment}
                                                onDownload={downloadAttachment}
                                                testIdPrefix="odreq"
                                            />
                                        </div>
                                    )}

                                    <div className="flex items-center gap-2 pt-1">
                                        <span className="text-xs text-slate-400 font-bold uppercase tracking-wider">Status:</span>
                                        <span className={`text-[11px] font-extrabold uppercase px-3 py-0.5 rounded-full border ${getStatusBadgeClass(o.status)}`}>
                                            {o.status || 'PENDING'}
                                        </span>
                                    </div>
                                </div>

                                {/* Actions */}
                                <div className="flex flex-wrap gap-2 w-full md:w-auto justify-end border-t md:border-t-0 pt-3 md:pt-0 border-slate-200">
                                    {isPending && (
                                        <>
                                            <button
                                                type="button"
                                                data-testid={`approve-od-${o.id}`}
                                                disabled={isActing}
                                                onClick={() => updateOdStatus(o.id, 'approved')}
                                                className="px-4 py-2 text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 rounded-xl shadow-sm hover:shadow active:scale-95 transition whitespace-nowrap flex items-center gap-1.5 disabled:opacity-50"
                                            >
                                                <CheckCircle className="w-3.5 h-3.5" />
                                                Approve
                                            </button>
                                            <button
                                                type="button"
                                                data-testid={`reject-od-${o.id}`}
                                                disabled={isActing}
                                                onClick={() => updateOdStatus(o.id, 'rejected')}
                                                className="px-4 py-2 text-xs font-bold text-white bg-rose-600 hover:bg-rose-700 rounded-xl shadow-sm hover:shadow active:scale-95 transition whitespace-nowrap flex items-center gap-1.5 disabled:opacity-50"
                                            >
                                                <XCircle className="w-3.5 h-3.5" />
                                                Reject
                                            </button>
                                        </>
                                    )}
                                    <button
                                        data-testid={`clear-od-${o.id}`}
                                        onClick={() => handleDeleteRequest(o.id, o.date)}
                                        className="px-3.5 py-2 text-xs font-bold text-slate-600 hover:text-slate-900 bg-white hover:bg-slate-100 border border-slate-200 rounded-xl active:scale-95 transition whitespace-nowrap flex items-center gap-1.5"
                                        title="Clear Application"
                                    >
                                        <Trash2 className="w-3.5 h-3.5 text-slate-400" />
                                        Clear
                                    </button>
                                </div>
                            </div>
                            );
                        })}
                    </div>
                )}
            </div>

            <ODAttachmentModal
                previewDoc={previewDoc}
                onClose={closeAttachment}
                onDownload={downloadAttachment}
            />
        </Layout>
    );
};

export default ODRequests;

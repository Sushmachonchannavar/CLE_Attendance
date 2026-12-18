import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Landmark, ArrowRight, CheckCircle2, LogOut, Sparkles, AlertCircle } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import CleLogo from '../components/CleLogo';
import api from '../utils/api';
import { CLE_INSTITUTES } from '../utils/institutes';

const SelectInstitute = () => {
    const { user, selectInstitute, logout } = useAuth();
    const navigate = useNavigate();
    const [institutes, setInstitutes] = useState(CLE_INSTITUTES);
    const [submittingId, setSubmittingId] = useState(null);
    const [error, setError] = useState('');

    useEffect(() => {
        let mounted = true;
        api.get('/auth/institutes')
            .then((res) => {
                if (mounted && Array.isArray(res.data?.institutes) && res.data.institutes.length > 0) {
                    const merged = res.data.institutes.map((srv) => {
                        const fallback = CLE_INSTITUTES.find((c) => Number(c.id) === Number(srv.id));
                        return {
                            ...fallback,
                            ...srv,
                            subtitle: fallback?.subtitle || 'CLE Society Campus'
                        };
                    });
                    setInstitutes(merged);
                }
            })
            .catch(() => {
                // Use canonical fallback list cleanly
            });
        return () => {
            mounted = false;
        };
    }, []);

    const handleSelect = async (inst) => {
        if (submittingId) return;
        setSubmittingId(inst.id);
        setError('');
        try {
            const res = await selectInstitute(inst.id);
            if (res.success) {
                navigate('/dashboard', { replace: true });
            } else {
                setError(res.error || 'Unable to select institute. Please try again.');
            }
        } catch (err) {
            setError(err.message || 'Unable to select institute. Please try again.');
        } finally {
            setSubmittingId(null);
        }
    };

    const handleLogout = async () => {
        try {
            await logout();
        } finally {
            navigate('/login', { replace: true });
        }
    };

    const activeId = user?.instituteId ? Number(user.instituteId) : null;

    return (
        <div className="min-h-screen bg-gradient-to-br from-[#0a1b42] via-[#0d2258] to-[#06112c] flex flex-col justify-center items-center px-4 py-8 relative overflow-hidden font-sans">
            <div className="absolute -top-32 -left-32 w-96 h-96 bg-blue-600/20 rounded-full blur-3xl pointer-events-none" />
            <div className="absolute -bottom-32 -right-32 w-96 h-96 bg-indigo-500/15 rounded-full blur-3xl pointer-events-none" />

            <div className="w-full max-w-2xl bg-white/95 backdrop-blur-xl rounded-3xl shadow-2xl border border-white/20 p-6 sm:p-10 relative z-10">
                <div className="flex flex-col items-center text-center mb-7">
                    <CleLogo size="md" variant="dark" className="mb-4" />
                    <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-amber-50 text-amber-700 border border-amber-200 mb-3">
                        <Sparkles className="w-3.5 h-3.5 text-amber-600" />
                        Principal / HOI Portal
                    </span>
                    <h1 className="text-2xl sm:text-3xl font-extrabold text-slate-900 tracking-tight">
                        Select Your Institute
                    </h1>
                    <p className="text-slate-500 text-xs sm:text-sm mt-1.5 max-w-md">
                        Choose the CLE Society institution you want to manage. Attendance, staff records, approvals, and reports will load exclusively for the selected institute.
                    </p>
                </div>

                {error && (
                    <div className="mb-5 p-3.5 bg-rose-50 border border-rose-200 text-rose-800 rounded-2xl flex items-center gap-2.5 text-xs font-semibold">
                        <AlertCircle className="w-4 h-4 shrink-0 text-rose-600" />
                        <span>{error}</span>
                    </div>
                )}

                <div className="space-y-3.5" data-testid="institute-selection-list">
                    {institutes.map((inst) => {
                        const isSelected = activeId === Number(inst.id);
                        const isBusy = submittingId === inst.id;
                        return (
                            <button
                                key={inst.id}
                                type="button"
                                data-testid={`institute-card-${inst.id}`}
                                disabled={Boolean(submittingId)}
                                onClick={() => handleSelect(inst)}
                                className={`w-full text-left p-4 sm:p-5 rounded-2xl border-2 transition-all duration-200 flex items-center gap-4 group cursor-pointer disabled:opacity-60 ${
                                    isSelected
                                        ? 'border-blue-600 bg-blue-50/70 shadow-md shadow-blue-600/10'
                                        : 'border-slate-200 bg-white hover:border-blue-500 hover:bg-blue-50/40 hover:shadow-md'
                                }`}
                            >
                                <div
                                    className={`w-12 h-12 rounded-2xl flex items-center justify-center shrink-0 transition-colors ${
                                        isSelected
                                            ? 'bg-blue-600 text-white shadow-sm'
                                            : 'bg-blue-50 text-blue-700 border border-blue-100 group-hover:bg-blue-600 group-hover:text-white'
                                    }`}
                                >
                                    <Landmark className="w-6 h-6" />
                                </div>
                                <div className="flex-1 min-w-0">
                                    <div className="flex items-center gap-2 flex-wrap">
                                        <h2 className="text-base sm:text-lg font-extrabold text-slate-900 leading-snug">
                                            {inst.name}
                                        </h2>
                                        {isSelected && (
                                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-extrabold uppercase bg-blue-600 text-white">
                                                <CheckCircle2 className="w-3 h-3" />
                                                Current
                                            </span>
                                        )}
                                    </div>
                                    <p className="text-xs text-slate-500 mt-0.5 font-medium">
                                        {inst.subtitle || 'CLE Society Campus'}
                                    </p>
                                </div>
                                <div className="shrink-0">
                                    {isBusy ? (
                                        <span className="inline-block w-5 h-5 border-2 border-blue-600 border-t-transparent rounded-full animate-spin" />
                                    ) : (
                                        <ArrowRight className="w-5 h-5 text-slate-400 group-hover:text-blue-600 group-hover:translate-x-1 transition-all" />
                                    )}
                                </div>
                            </button>
                        );
                    })}
                </div>

                <div className="mt-7 pt-5 border-t border-slate-100 flex flex-col sm:flex-row items-center justify-between gap-3">
                    {activeId ? (
                        <button
                            type="button"
                            onClick={() => navigate('/dashboard', { replace: true })}
                            className="text-xs font-bold text-blue-600 hover:text-blue-800 cursor-pointer"
                        >
                            ← Back to Principal Dashboard
                        </button>
                    ) : (
                        <span className="text-xs text-slate-400 font-medium">
                            Authenticated as {user?.name || 'Principal'} (+91 {user?.phone})
                        </span>
                    )}

                    <button
                        type="button"
                        onClick={handleLogout}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-bold text-rose-600 hover:bg-rose-50 rounded-xl transition cursor-pointer"
                    >
                        <LogOut className="w-4 h-4" />
                        Logout
                    </button>
                </div>
            </div>
        </div>
    );
};

export default SelectInstitute;

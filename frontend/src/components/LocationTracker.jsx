import { useEffect, useRef, useState, useCallback } from 'react';
import { useAuth } from '../context/AuthContext';
import api, { getBaseURL } from '../utils/api';
import { getDistanceFromLatLonInMeters, isInsideCampusGeofence } from '../utils/geofence';
import { Capacitor, CapacitorHttp, registerPlugin } from '@capacitor/core';
import { App as CapacitorApp } from '@capacitor/app';
import { 
    Radio, 
    ShieldCheck, 
    WifiOff, 
    AlertTriangle, 
    Info, 
    Settings, 
    X,
    CheckCircle2
} from 'lucide-react';

const BackgroundGeolocation = registerPlugin('BackgroundGeolocation');

const OFFLINE_QUEUE_KEY = 'cle_offline_location_queue';
const PENDING_AUTO_PUNCH_OUT_KEY = 'cle_pending_auto_punch_out';
const MAX_QUEUE_SIZE = 100;
const ACCURACY_THRESHOLD_METERS = 100; // Reject coarse >100m Wi-Fi/cell-tower readings
const AUTO_EXIT_MAX_ACCURACY_METERS = 80; // Require accurate GPS readings to confirm geofence exit
const MIN_MOVEMENT_METERS = 5;
const HEARTBEAT_INTERVAL_MS = 30000;
const RETRY_INTERVAL_MS = 5000;
const MAX_CLIENT_FIX_AGE_MS = 5 * 60 * 1000;

const generateRequestId = () => {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    return `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
};

const lastReportedSecurityEvents = {};
const reportClientSecurityEvent = ({ eventType, reason, accuracy = null, context = 'LocationTracker' }) => {
    const now = Date.now();
    if (lastReportedSecurityEvents[eventType] && now - lastReportedSecurityEvents[eventType] < 30000) {
        return;
    }
    lastReportedSecurityEvents[eventType] = now;
    if (!localStorage.getItem('token')) return;
    api.post('/security/client-event', { eventType, reason, accuracy, context }).catch(() => {});
};

const getDistance = getDistanceFromLatLonInMeters;

const getPendingAutoPunchOut = () => {
    try {
        const raw = localStorage.getItem(PENDING_AUTO_PUNCH_OUT_KEY);
        return raw ? JSON.parse(raw) : null;
    } catch {
        return null;
    }
};

const savePendingAutoPunchOut = (payload) => {
    try {
        if (!payload) {
            localStorage.removeItem(PENDING_AUTO_PUNCH_OUT_KEY);
        } else {
            localStorage.setItem(PENDING_AUTO_PUNCH_OUT_KEY, JSON.stringify(payload));
        }
    } catch (e) {
        console.error('Failed to persist pending auto-punch-out:', e);
    }
};

const getOfflineQueue = () => {
    try {
        const raw = localStorage.getItem(OFFLINE_QUEUE_KEY);
        return raw ? JSON.parse(raw) : [];
    } catch {
        return [];
    }
};

const saveOfflineQueue = (queue) => {
    try {
        // Enforce FIFO limit to minimize storage and prevent accumulation
        const trimmed = queue.slice(-MAX_QUEUE_SIZE);
        localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(trimmed));
    } catch (e) {
        console.error('Failed to save offline queue:', e);
    }
};

const LocationTracker = () => {
    const { user } = useAuth();
    const [isTracking, setIsTracking] = useState(false);
    const [lastFix, setLastFix] = useState(null);
    const [queueCount, setQueueCount] = useState(0);
    const [permissionError, setPermissionError] = useState(null);
    const [gpsWarning, setGpsWarning] = useState(null);
    const [showPrivacyModal, setShowPrivacyModal] = useState(false);
    const [isOnline, setIsOnline] = useState(navigator.onLine);

    const isPunchedInRef = useRef(false);
    const nativeWatcherIdRef = useRef(null);
    const webWatchIdRef = useRef(null);
    const intervalIdRef = useRef(null);
    const retryTimerRef = useRef(null);
    const isVerifyingStartRef = useRef(false);
    const autoPunchOutInProgressRef = useRef(false);
    const lastSentLocationRef = useRef(null);
    const isFlushingRef = useRef(false);
    const highAccuracyRef = useRef(true);

    // Post JSON payload via native CapacitorHttp (background-safe) or standard web api
    const postAuthorizedJson = useCallback(async (endpointPath, payload) => {
        const token = localStorage.getItem('token');
        if (!token) return { success: false, error: 'No auth token' };

        const targetUrl = `${getBaseURL()}${endpointPath}`;

        if (Capacitor.isNativePlatform()) {
            // CapacitorHttp avoids background WebView HTTP suspension on Android/iOS
            const response = await CapacitorHttp.post({
                url: targetUrl,
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${token}`
                },
                data: payload
            });

            if (response.status >= 200 && response.status < 300) {
                return { success: true, data: response.data };
            }
            const err = new Error(`HTTP ${response.status}: ${JSON.stringify(response.data)}`);
            err.httpStatus = response.status;
            err.response = { status: response.status, data: response.data };
            throw err;
        } else {
            const res = await api.post(endpointPath, payload);
            return { success: true, data: res.data };
        }
    }, []);

    const postLocationPayload = useCallback(
        (payload) => postAuthorizedJson('/employee/location', payload),
        [postAuthorizedJson]
    );

    // Stop all tracking services immediately
    const stopTracking = useCallback(async () => {
        isVerifyingStartRef.current = false;

        if (nativeWatcherIdRef.current) {
            const idToRemove = nativeWatcherIdRef.current;
            nativeWatcherIdRef.current = null;
            try {
                await BackgroundGeolocation.removeWatcher({ id: idToRemove });
            } catch (err) {
                console.warn('Error removing native watcher:', err);
            }
        }

        if (webWatchIdRef.current !== null && navigator.geolocation) {
            navigator.geolocation.clearWatch(webWatchIdRef.current);
            webWatchIdRef.current = null;
        }

        if (intervalIdRef.current) {
            clearInterval(intervalIdRef.current);
            intervalIdRef.current = null;
        }

        lastSentLocationRef.current = null;
        setGpsWarning(null);
        setIsTracking(false);
    }, []);

    const finalizeAutoPunchOut = useCallback((record, message = 'Campus boundary exit detected. Automatic Punch-Out has been recorded.') => {
        savePendingAutoPunchOut(null);
        localStorage.removeItem(OFFLINE_QUEUE_KEY);
        setQueueCount(0);
        isPunchedInRef.current = false;
        if (retryTimerRef.current) {
            clearTimeout(retryTimerRef.current);
            retryTimerRef.current = null;
        }
        stopTracking();

        window.dispatchEvent(new CustomEvent('punch-status-change', {
            detail: {
                punchedIn: false,
                punchedOut: true,
                isAutoExit: true,
                record: record || null,
                message
            }
        }));
    }, [stopTracking]);

    // Flush any pending auto-punch-out queued during offline disconnect or transient error
    const flushPendingAutoPunchOut = useCallback(async () => {
        const pending = getPendingAutoPunchOut();
        if (!pending || autoPunchOutInProgressRef.current) return;
        const token = localStorage.getItem('token');
        if (!token) return;

        if (!navigator.onLine) {
            if (!retryTimerRef.current) {
                retryTimerRef.current = setTimeout(() => {
                    retryTimerRef.current = null;
                    flushPendingAutoPunchOut();
                }, RETRY_INTERVAL_MS);
            }
            return;
        }

        autoPunchOutInProgressRef.current = true;
        try {
            const payload = {
                lat: pending.lat,
                lng: pending.lng,
                accuracy: pending.accuracy ?? null,
                isAutoExit: true,
                eventTimestamp: pending.eventTimestamp,
                isOfflineRetry: Boolean(pending.isOfflineRetry),
                requestId: pending.requestId || generateRequestId()
            };
            const res = await postAuthorizedJson('/attendance/auto-punch-out', payload);
            finalizeAutoPunchOut(
                res.data?.record || { punch_out_time: res.data?.time, punch_out_utc: res.data?.utcTime },
                'Campus boundary exit detected. Automatic Punch-Out has been recorded.'
            );
        } catch (err) {
            const status = err?.response?.status || err?.httpStatus;
            const errData = err?.response?.data;

            if (status === 409 && errData?.alreadyCompleted) {
                // Already recorded on backend (idempotent completion)
                finalizeAutoPunchOut(errData.record, 'Automatic Punch-Out recorded.');
                return;
            }

            if (status === 400 || status === 401 || status === 403) {
                // Stale or unauthorized session, or user actually inside geofence -> clear pending queue
                savePendingAutoPunchOut(null);
                return;
            }

            // Network or server outage -> preserve eventTimestamp and schedule safe retry (NO deadlock)
            savePendingAutoPunchOut({
                ...pending,
                isOfflineRetry: true
            });
            if (!retryTimerRef.current) {
                retryTimerRef.current = setTimeout(() => {
                    retryTimerRef.current = null;
                    flushPendingAutoPunchOut();
                }, RETRY_INTERVAL_MS);
            }
        } finally {
            autoPunchOutInProgressRef.current = false;
        }
    }, [postAuthorizedJson, finalizeAutoPunchOut]);

    // Flush any offline queued locations (only inside-campus coordinates permitted)
    const flushOfflineQueue = useCallback(async () => {
        if (isFlushingRef.current || !isPunchedInRef.current) return;
        const queue = getOfflineQueue().filter((pt) => isInsideCampusGeofence(pt.lat, pt.lng).isInside);
        if (queue.length === 0) {
            localStorage.removeItem(OFFLINE_QUEUE_KEY);
            setQueueCount(0);
            return;
        }

        isFlushingRef.current = true;
        try {
            const res = await postLocationPayload({ locations: queue });
            localStorage.removeItem(OFFLINE_QUEUE_KEY);
            setQueueCount(0);
            if (res.data?.autoPunchedOut || res.data?.alreadyCompleted) {
                finalizeAutoPunchOut(
                    res.data.record || { punch_out_time: res.data.time, punch_out_utc: res.data.utcTime },
                    res.data.message || 'Campus boundary exit detected during offline sync. Automatic Punch-Out recorded.'
                );
            }
        } catch (err) {
            const status = err?.response?.status || err?.httpStatus;
            if (status === 400 || status === 401 || status === 403) {
                localStorage.removeItem(OFFLINE_QUEUE_KEY);
                setQueueCount(0);
                if (err?.response?.data?.alreadyCompleted && err?.response?.data?.record) {
                    finalizeAutoPunchOut(err.response.data.record);
                }
            } else {
                console.warn('Queue flush retry deferred:', err?.message || err);
            }
        } finally {
            isFlushingRef.current = false;
        }
    }, [postLocationPayload, finalizeAutoPunchOut]);

    // Keep online state in sync and flush pending retries immediately on reconnect
    useEffect(() => {
        const handleOnline = () => {
            setIsOnline(true);
            flushPendingAutoPunchOut();
            flushOfflineQueue();
        };
        const handleOffline = () => setIsOnline(false);

        window.addEventListener('online', handleOnline);
        window.addEventListener('offline', handleOffline);

        setQueueCount(getOfflineQueue().length);
        flushPendingAutoPunchOut();

        return () => {
            window.removeEventListener('online', handleOnline);
            window.removeEventListener('offline', handleOffline);
            if (retryTimerRef.current) {
                clearTimeout(retryTimerRef.current);
                retryTimerRef.current = null;
            }
        };
    }, [flushPendingAutoPunchOut, flushOfflineQueue]);

    // Securely queue inside-campus location when offline (deduplicating < 5m stationary duplicates)
    const queueLocation = useCallback((point) => {
        if (!isInsideCampusGeofence(point.lat, point.lng).isInside) {
            return;
        }
        const queue = getOfflineQueue();
        const last = queue[queue.length - 1];
        if (last && getDistance(last.lat, last.lng, point.lat, point.lng) < MIN_MOVEMENT_METERS) {
            return;
        }
        queue.push({
            lat: point.lat,
            lng: point.lng,
            accuracy: point.accuracy,
            timestamp: point.timestamp || new Date().toISOString()
        });
        saveOfflineQueue(queue);
        setQueueCount(queue.length);
    }, []);

    // Trigger immediate GPS tracking shutdown + auto-punch-out upon accurate outside reading
    const handleOutsideExit = useCallback((lat, lng, cleanAccuracy, timestamp) => {
        console.log('[Geofence Exit] Accurate outside-campus reading confirmed -> stopping GPS tracking & triggering automatic punch-out.');
        isPunchedInRef.current = false;
        localStorage.removeItem(OFFLINE_QUEUE_KEY);
        setQueueCount(0);
        stopTracking();

        if (!getPendingAutoPunchOut()) {
            savePendingAutoPunchOut({
                lat,
                lng,
                accuracy: cleanAccuracy,
                eventTimestamp: timestamp,
                isAutoExit: true,
                isOfflineRetry: !navigator.onLine,
                requestId: generateRequestId()
            });
        }
        flushPendingAutoPunchOut();
    }, [stopTracking, flushPendingAutoPunchOut]);

    // Process a new incoming location reading (movement telemetry strictly inside campus + immediate exit stop outside)
    const handleNewLocation = useCallback(
        async (lat, lng, accuracy, rawTimestamp, { forceHeartbeat = false, isMock = false } = {}) => {
            if (!isPunchedInRef.current) return;

            if (!Number.isFinite(lat) || !Number.isFinite(lng) || (Math.abs(lat) < 1e-6 && Math.abs(lng) < 1e-6)) {
                reportClientSecurityEvent({
                    eventType: 'STALE_OR_REPLAY_GPS',
                    reason: 'Invalid or Null Island client GPS reading discarded.'
                });
                return;
            }

            if (isMock) {
                setGpsWarning('Simulated GPS provider detected. Live tracking suspended.');
                reportClientSecurityEvent({
                    eventType: 'SIMULATED_GPS_SUSPECT',
                    reason: 'Device reported simulated/mock location provider.'
                });
                isPunchedInRef.current = false;
                stopTracking();
                return;
            }

            // Reject stale cached timestamps older than MAX_CLIENT_FIX_AGE_MS
            const rawMs = typeof rawTimestamp === 'number'
                ? rawTimestamp
                : (rawTimestamp ? Date.parse(rawTimestamp) : NaN);
            if (Number.isFinite(rawMs) && Date.now() - rawMs > MAX_CLIENT_FIX_AGE_MS) {
                setGpsWarning('Old or cached GPS reading ignored. Waiting for fresh location fix...');
                reportClientSecurityEvent({
                    eventType: 'STALE_OR_REPLAY_GPS',
                    reason: 'Client rejected stale cached GPS timestamp before transmission.'
                });
                return;
            }

            // Discard coarse/inaccurate GPS fixes (> 100m, e.g. Wi-Fi/cell-tower fallback)
            if (accuracy && accuracy > ACCURACY_THRESHOLD_METERS) {
                setGpsWarning(`Inaccurate GPS signal (±${Math.round(accuracy)}m). Location unavailable until clearer fix.`);
                reportClientSecurityEvent({
                    eventType: 'GPS_ACCURACY_LOW',
                    reason: `Inaccurate GPS precision (±${Math.round(accuracy)}m) safely ignored.`,
                    accuracy
                });
                return;
            }

            const timestamp = rawTimestamp ? new Date(rawTimestamp).toISOString() : new Date().toISOString();
            const cleanAccuracy = accuracy !== undefined && accuracy !== null && Number.isFinite(Number(accuracy))
                ? Number(accuracy)
                : null;

            const { isInside } = isInsideCampusGeofence(lat, lng);
            const isAccurateForGeofence = cleanAccuracy === null || cleanAccuracy <= AUTO_EXIT_MAX_ACCURACY_METERS;

            // 1. Crossed outside campus boundary:
            //    - Ignore inaccurate jitter safely (do not send outside coordinates)
            //    - On accurate outside reading, IMMEDIATELY stop continuous GPS tracking, do NOT send to /employee/location, and trigger auto-punch-out
            if (!isInside) {
                if (!isAccurateForGeofence) {
                    setGpsWarning(`Inaccurate outside GPS reading (±${Math.round(cleanAccuracy)}m) ignored.`);
                    return;
                }
                handleOutsideExit(lat, lng, cleanAccuracy, timestamp);
                return;
            }

            // Inside campus boundary -> valid live update
            setLastFix({ lat, lng, accuracy: cleanAccuracy || 0, time: new Date() });
            setPermissionError(null);
            setGpsWarning(null);
            window.dispatchEvent(new CustomEvent('cle:live-location-fix', {
                detail: { lat, lng, accuracy: cleanAccuracy || 0, timestamp: Date.now() }
            }));

            // 2. Movement Telemetry Delivery (deduplicated < 5m stationary updates)
            const lastSent = lastSentLocationRef.current;
            const nowMs = Date.now();
            const movedMeters = lastSent ? getDistance(lat, lng, lastSent.lat, lastSent.lng) : Infinity;
            const elapsedMs = lastSent ? nowMs - lastSent.time : Infinity;

            if (lastSent && movedMeters < MIN_MOVEMENT_METERS && (!forceHeartbeat || elapsedMs < HEARTBEAT_INTERVAL_MS)) {
                return;
            }

            const point = { lat, lng, accuracy: cleanAccuracy, timestamp, requestId: generateRequestId() };

            // If offline, queue meaningful inside-campus movements
            if (!navigator.onLine) {
                queueLocation(point);
                lastSentLocationRef.current = { lat, lng, time: nowMs };
                return;
            }

            try {
                const res = await postLocationPayload(point);
                lastSentLocationRef.current = { lat, lng, time: nowMs };

                if (res.data?.autoPunchedOut || res.data?.alreadyCompleted) {
                    finalizeAutoPunchOut(
                        res.data.record || { punch_out_time: res.data.time, punch_out_utc: res.data.utcTime },
                        res.data.message || 'Automatic Punch-Out recorded on campus exit.'
                    );
                    return;
                }

                const pendingQueue = getOfflineQueue();
                if (pendingQueue.length > 0) {
                    flushOfflineQueue();
                }
            } catch (err) {
                const status = err?.response?.status || err?.httpStatus;
                if (status === 400 || status === 401 || status === 403) {
                    if (err?.response?.data?.alreadyCompleted && err?.response?.data?.record) {
                        finalizeAutoPunchOut(err.response.data.record);
                    } else if (err?.response?.data?.ignored) {
                        // Inaccurate reading rejected safely without killing valid inside session
                        return;
                    } else {
                        isPunchedInRef.current = false;
                        stopTracking();
                    }
                    return;
                }
                console.warn('Location delivery failed, buffering inside fix to offline queue:', err?.message || err);
                queueLocation(point);
            }
        },
        [postLocationPayload, queueLocation, flushOfflineQueue, handleOutsideExit, finalizeAutoPunchOut, stopTracking]
    );

    // Acquire one fresh non-cached browser fix before initializing continuous watchPosition
    const acquireFreshBrowserFix = useCallback(() => {
        return new Promise((resolve, reject) => {
            if (!navigator.geolocation) {
                reject(new Error('Geolocation is not supported on this browser.'));
                return;
            }

            navigator.geolocation.getCurrentPosition(
                (pos) => {
                    resolve({
                        lat: pos.coords.latitude,
                        lng: pos.coords.longitude,
                        accuracy: pos.coords.accuracy ?? null,
                        timestamp: pos.timestamp || Date.now()
                    });
                },
                (err) => {
                    if (err.code === 1) {
                        reject(err);
                        return;
                    }
                    navigator.geolocation.getCurrentPosition(
                        (fallbackPos) => {
                            resolve({
                                lat: fallbackPos.coords.latitude,
                                lng: fallbackPos.coords.longitude,
                                accuracy: fallbackPos.coords.accuracy ?? null,
                                timestamp: fallbackPos.timestamp || Date.now()
                            });
                        },
                        (fallbackErr) => reject(fallbackErr),
                        { enableHighAccuracy: false, maximumAge: 0, timeout: 15000 }
                    );
                },
                { enableHighAccuracy: true, maximumAge: 0, timeout: 10000 }
            );
        });
    }, []);

    // Start tracking services strictly AFTER confirming the device is inside the campus boundary
    const startTracking = useCallback(async (prefetchedFix = null) => {
        if (!isPunchedInRef.current || nativeWatcherIdRef.current || webWatchIdRef.current !== null || isVerifyingStartRef.current) {
            return;
        }

        setPermissionError(null);
        setGpsWarning(null);
        highAccuracyRef.current = true;

        const beginNativeWatcher = async () => {
            try {
                const watcherId = await BackgroundGeolocation.addWatcher(
                    {
                        backgroundTitle: 'CLE Campus Duty Active',
                        backgroundMessage: 'Attendance location tracking active inside campus.',
                        requestPermissions: true,
                        stale: false,
                        distanceFilter: 5
                    },
                    (location, error) => {
                        if (!isPunchedInRef.current) return;
                        if (error) {
                            if (error.code === 'NOT_AUTHORIZED') {
                                setPermissionError('Background location permission denied. Tap Settings to allow "All the time".');
                                reportClientSecurityEvent({
                                    eventType: 'GPS_PERMISSION_DENIED',
                                    reason: 'Native background location permission denied.'
                                });
                            } else {
                                setGpsWarning(error.message || 'GPS location error');
                                reportClientSecurityEvent({
                                    eventType: 'GPS_UNAVAILABLE',
                                    reason: error.message || 'Native GPS location unavailable.'
                                });
                            }
                            return;
                        }

                        if (location && typeof location.latitude === 'number' && typeof location.longitude === 'number') {
                            handleNewLocation(
                                location.latitude,
                                location.longitude,
                                location.accuracy,
                                location.time,
                                { isMock: Boolean(location.isMock || location.simulated) }
                            );
                        }
                    }
                );

                if (!isPunchedInRef.current) {
                    BackgroundGeolocation.removeWatcher({ id: watcherId }).catch(() => {});
                    return true;
                }

                nativeWatcherIdRef.current = watcherId;
                return true;
            } catch (nativeErr) {
                console.warn('Native background watcher failed, falling back to web geolocation:', nativeErr);
                return false;
            }
        };

        const beginWebWatchers = () => {
            if (!isPunchedInRef.current) return;
            if (!navigator.geolocation) {
                setPermissionError('Geolocation is not supported on this browser.');
                setIsTracking(false);
                return;
            }

            const attachWebWatch = (useHighAccuracy) => {
                if (!isPunchedInRef.current) return;
                if (webWatchIdRef.current !== null) {
                    navigator.geolocation.clearWatch(webWatchIdRef.current);
                    webWatchIdRef.current = null;
                }
                highAccuracyRef.current = useHighAccuracy;

                webWatchIdRef.current = navigator.geolocation.watchPosition(
                    (pos) => {
                        if (!isPunchedInRef.current) return;
                        const { latitude, longitude, accuracy } = pos.coords;
                        handleNewLocation(latitude, longitude, accuracy, pos.timestamp);
                    },
                    (err) => {
                        console.warn(`Web watch error (highAccuracy=${useHighAccuracy}):`, err.message);
                        if (err.code === 1) {
                            setPermissionError('Location permission denied. Enable location access in browser settings.');
                            reportClientSecurityEvent({
                                eventType: 'GPS_PERMISSION_DENIED',
                                reason: 'Browser geolocation permission denied during live duty watch.'
                            });
                            stopTracking();
                        } else if (useHighAccuracy && (err.code === 2 || err.code === 3)) {
                            if (err.code === 2) {
                                reportClientSecurityEvent({
                                    eventType: 'GPS_UNAVAILABLE',
                                    reason: 'High-accuracy GPS position unavailable; falling back to network location.'
                                });
                            }
                            setGpsWarning('High-accuracy GPS slow indoors — using Wi-Fi/cellular positioning.');
                            attachWebWatch(false);
                        } else if (err.code === 2) {
                            reportClientSecurityEvent({
                                eventType: 'GPS_UNAVAILABLE',
                                reason: 'Geolocation position unavailable during active tracking.'
                            });
                        }
                    },
                    {
                        enableHighAccuracy: useHighAccuracy,
                        maximumAge: 0,
                        timeout: useHighAccuracy ? 15000 : 25000
                    }
                );
            };

            attachWebWatch(true);

            const configuredInterval = import.meta.env.VITE_LOCATION_INTERVAL
                ? parseInt(import.meta.env.VITE_LOCATION_INTERVAL, 10)
                : HEARTBEAT_INTERVAL_MS;
            const pollMs = Math.max(10000, configuredInterval);

            intervalIdRef.current = setInterval(() => {
                if (navigator.geolocation && isPunchedInRef.current) {
                    navigator.geolocation.getCurrentPosition(
                        (pos) => {
                            const { latitude, longitude, accuracy } = pos.coords;
                            handleNewLocation(latitude, longitude, accuracy, pos.timestamp, { forceHeartbeat: true });
                        },
                        (hbErr) => {
                            if (hbErr?.code === 1) {
                                setPermissionError('Location permission denied. Enable location access in browser settings.');
                                reportClientSecurityEvent({
                                    eventType: 'GPS_PERMISSION_DENIED',
                                    reason: 'Browser geolocation permission denied during heartbeat check.'
                                });
                                stopTracking();
                            } else if (hbErr?.code === 2) {
                                setGpsWarning('GPS signal unavailable. Location marked unavailable.');
                                reportClientSecurityEvent({
                                    eventType: 'GPS_UNAVAILABLE',
                                    reason: 'Geolocation unavailable during active duty heartbeat.'
                                });
                            }
                        },
                        { enableHighAccuracy: highAccuracyRef.current, maximumAge: 0, timeout: 12000 }
                    );
                }
            }, pollMs);
        };

        // 1. Native Capacitor platform path
        if (Capacitor.isNativePlatform()) {
            if (prefetchedFix && Number.isFinite(prefetchedFix.lat) && Number.isFinite(prefetchedFix.lng)) {
                const { isInside } = isInsideCampusGeofence(prefetchedFix.lat, prefetchedFix.lng);
                if (!isInside) {
                    handleOutsideExit(prefetchedFix.lat, prefetchedFix.lng, prefetchedFix.accuracy ?? null, new Date().toISOString());
                    return;
                }
            }
            setIsTracking(true);
            const startedNative = await beginNativeWatcher();
            if (startedNative) {
                if (prefetchedFix && Number.isFinite(prefetchedFix.lat) && Number.isFinite(prefetchedFix.lng)) {
                    handleNewLocation(prefetchedFix.lat, prefetchedFix.lng, prefetchedFix.accuracy, prefetchedFix.timestamp || Date.now(), { forceHeartbeat: true });
                }
                return;
            }
        }

        // 2. Web browser path: validate fresh inside-campus fix BEFORE attaching watchPosition()
        let verifiedFix = null;
        const hasValidPrefetch = Boolean(
            prefetchedFix &&
            Number.isFinite(prefetchedFix.lat) &&
            Number.isFinite(prefetchedFix.lng) &&
            (!prefetchedFix.timestamp || Date.now() - Number(prefetchedFix.timestamp) <= 15000)
        );

        if (hasValidPrefetch) {
            verifiedFix = prefetchedFix;
        } else {
            isVerifyingStartRef.current = true;
            try {
                verifiedFix = await acquireFreshBrowserFix();
            } catch (err) {
                isVerifyingStartRef.current = false;
                if (err?.code === 1) {
                    setPermissionError('Location permission denied. Enable location access to verify campus presence.');
                    reportClientSecurityEvent({
                        eventType: 'GPS_PERMISSION_DENIED',
                        reason: 'Browser denied geolocation permission when verifying campus presence.'
                    });
                } else {
                    setGpsWarning(err?.message || 'Unable to acquire fresh GPS fix for campus verification.');
                    reportClientSecurityEvent({
                        eventType: 'GPS_UNAVAILABLE',
                        reason: err?.message || 'Unable to acquire fresh GPS fix during duty tracking.'
                    });
                }
                return;
            } finally {
                isVerifyingStartRef.current = false;
            }
        }

        if (!isPunchedInRef.current || !verifiedFix) {
            return;
        }

        if (verifiedFix.accuracy && verifiedFix.accuracy > ACCURACY_THRESHOLD_METERS) {
            setGpsWarning(`Inaccurate GPS precision (±${Math.round(verifiedFix.accuracy)}m). Tracking paused until clearer fix.`);
            reportClientSecurityEvent({
                eventType: 'GPS_ACCURACY_LOW',
                reason: `Start tracking blocked due to coarse GPS accuracy (±${Math.round(verifiedFix.accuracy)}m).`,
                accuracy: verifiedFix.accuracy
            });
            return;
        }

        const { isInside } = isInsideCampusGeofence(verifiedFix.lat, verifiedFix.lng);
        const cleanAccuracy = verifiedFix.accuracy !== undefined && verifiedFix.accuracy !== null && Number.isFinite(Number(verifiedFix.accuracy))
            ? Number(verifiedFix.accuracy)
            : null;
        const isAccurate = cleanAccuracy === null || cleanAccuracy <= AUTO_EXIT_MAX_ACCURACY_METERS;

        if (!isInside) {
            if (isAccurate) {
                const exitIso = verifiedFix.timestamp ? new Date(verifiedFix.timestamp).toISOString() : new Date().toISOString();
                handleOutsideExit(verifiedFix.lat, verifiedFix.lng, cleanAccuracy, exitIso);
            } else {
                setGpsWarning(`Outside reading ignored (±${Math.round(cleanAccuracy)}m). Cannot start tracking outside campus.`);
            }
            return;
        }

        setIsTracking(true);
        beginWebWatchers();
        handleNewLocation(verifiedFix.lat, verifiedFix.lng, cleanAccuracy, verifiedFix.timestamp || Date.now(), { forceHeartbeat: true });
    }, [acquireFreshBrowserFix, handleNewLocation, handleOutsideExit, stopTracking]);

    // Check attendance punch status on backend before initiating tracking
    const checkPunchStatus = useCallback(async () => {
        try {
            const res = await api.get('/attendance/status');
            const isPunched = res.data.punchedIn && !res.data.punchedOut;
            isPunchedInRef.current = isPunched;
            if (isPunched) {
                startTracking();
            } else {
                stopTracking();
            }
        } catch (err) {
            console.error('Failed to check punch status for tracking:', err?.message || err);
            stopTracking();
        }
    }, [startTracking, stopTracking]);

    // Lifecycle manager
    useEffect(() => {
        if (!user || user.role?.toLowerCase() !== 'staff') {
            isPunchedInRef.current = false;
            stopTracking();
            return;
        }

        checkPunchStatus();

        const handleStatusChange = (e) => {
            const detail = e.detail || {};
            const isPunched = Boolean(detail.punchedIn);
            isPunchedInRef.current = isPunched;
            if (isPunched) {
                const prefetchedFix = (Number.isFinite(detail.lat) && Number.isFinite(detail.lng))
                    ? { lat: detail.lat, lng: detail.lng, accuracy: detail.accuracy ?? null, timestamp: Date.now() }
                    : null;
                startTracking(prefetchedFix);
            } else {
                if (detail.logout) {
                    localStorage.removeItem(OFFLINE_QUEUE_KEY);
                    savePendingAutoPunchOut(null);
                    setQueueCount(0);
                }
                stopTracking();
            }
        };

        // Recover cleanly only if still punched in when browser tab resumes from background sleep
        const handleVisibilityResume = () => {
            if (document.visibilityState === 'visible' && isPunchedInRef.current) {
                checkPunchStatus();
                flushOfflineQueue();
                if (!Capacitor.isNativePlatform() && navigator.geolocation && isPunchedInRef.current) {
                    navigator.geolocation.getCurrentPosition(
                        (pos) => handleNewLocation(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy, pos.timestamp, { forceHeartbeat: true }),
                        () => {},
                        { enableHighAccuracy: highAccuracyRef.current, maximumAge: 0, timeout: 10000 }
                    );
                }
            }
        };

        window.addEventListener('punch-status-change', handleStatusChange);
        document.addEventListener('visibilitychange', handleVisibilityResume);
        window.addEventListener('focus', handleVisibilityResume);

        let appStateHandle = null;
        if (Capacitor.isNativePlatform()) {
            Promise.resolve(
                CapacitorApp.addListener('appStateChange', ({ isActive }) => {
                    if (isActive && isPunchedInRef.current) {
                        checkPunchStatus();
                    }
                    flushPendingAutoPunchOut();
                    flushOfflineQueue();
                })
            )
                .then((handle) => {
                    appStateHandle = handle;
                })
                .catch(() => {});
        }

        return () => {
            window.removeEventListener('punch-status-change', handleStatusChange);
            document.removeEventListener('visibilitychange', handleVisibilityResume);
            window.removeEventListener('focus', handleVisibilityResume);
            if (appStateHandle && typeof appStateHandle.remove === 'function') {
                appStateHandle.remove();
            }
            stopTracking();
        };
    }, [user, checkPunchStatus, startTracking, stopTracking, flushPendingAutoPunchOut, flushOfflineQueue, handleNewLocation]);

    // Open device settings for permission troubleshooting
    const handleOpenSettings = async () => {
        if (Capacitor.isNativePlatform()) {
            try {
                await BackgroundGeolocation.openSettings();
            } catch (err) {
                console.error('Cannot open native settings:', err);
            }
        } else {
            alert('Please enable location permissions in your browser address bar.');
        }
    };

    // Do not render anything if user is not staff or not punched in
    if (!user || user.role?.toLowerCase() !== 'staff' || !isTracking) {
        return null;
    }

    return (
        <>
            {/* Persistent, privacy-conscious tracking status bar for active staff */}
            <aside 
                aria-label="Attendance Location Tracking Status"
                className="fixed bottom-4 left-4 right-4 sm:left-auto sm:right-6 sm:w-96 z-40 bg-white/95 backdrop-blur-md border border-slate-200/90 rounded-2xl shadow-lg p-3.5 text-slate-800 transition-all duration-300"
            >
                <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5 min-w-0">
                        {/* Status beacon */}
                        <div className="relative flex-shrink-0">
                            <span className="flex h-3 w-3">
                                <span className={`animate-ping absolute inline-flex h-full w-full rounded-full opacity-75 ${permissionError ? 'bg-rose-400' : isOnline ? 'bg-emerald-400' : 'bg-amber-400'}`}></span>
                                <span className={`relative inline-flex rounded-full h-3 w-3 ${permissionError ? 'bg-rose-500' : isOnline ? 'bg-emerald-500' : 'bg-amber-500'}`}></span>
                            </span>
                        </div>

                        <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                                <Radio className="w-3.5 h-3.5 text-blue-600" />
                                <span className="text-xs font-semibold tracking-tight text-slate-900 truncate">
                                    Duty Tracking Active
                                </span>
                            </div>
                            <p className="text-[11px] text-slate-500 truncate mt-0.5">
                                {permissionError ? (
                                    <span className="text-rose-600 font-medium">Permission required</span>
                                ) : gpsWarning ? (
                                    <span className="text-amber-600 font-medium">{gpsWarning}</span>
                                ) : queueCount > 0 ? (
                                    <span className="text-amber-600 font-medium">Offline: {queueCount} fixes queued</span>
                                ) : lastFix ? (
                                    `Acc: ±${Math.round(lastFix.accuracy)}m • Synced ${lastFix.time.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
                                ) : (
                                    'Acquiring GPS fix...'
                                )}
                            </p>
                        </div>
                    </div>

                    <div className="flex items-center gap-1.5 flex-shrink-0">
                        {permissionError ? (
                            <button
                                onClick={handleOpenSettings}
                                className="px-2.5 py-1 text-xs font-medium bg-rose-50 text-rose-700 hover:bg-rose-100 rounded-lg border border-rose-200 transition-colors flex items-center gap-1"
                                title="Open Device Settings"
                            >
                                <Settings className="w-3 h-3" />
                                Settings
                            </button>
                        ) : null}

                        <button
                            onClick={() => setShowPrivacyModal(true)}
                            className="p-1.5 text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-colors"
                            title="Location Tracking & Privacy Policy"
                            aria-label="View Location Privacy Policy"
                        >
                            <Info className="w-4 h-4" />
                        </button>
                    </div>
                </div>

                {/* Battery and permission advisory if an issue is detected */}
                {permissionError && (
                    <div className="mt-2.5 pt-2 border-t border-slate-100 flex items-start gap-2 text-[11px] text-rose-700">
                        <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
                        <span>{permissionError}</span>
                    </div>
                )}
            </aside>

            {/* Transparent Disclosure & Privacy Policy Modal */}
            {showPrivacyModal && (
                <div 
                    role="dialog"
                    aria-modal="true"
                    aria-labelledby="privacy-modal-title"
                    className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-sm animate-fade-in"
                >
                    <div className="bg-white rounded-3xl max-w-md w-full shadow-2xl border border-slate-200 p-6 space-y-4">
                        <div className="flex items-center justify-between pb-3 border-b border-slate-100">
                            <div className="flex items-center gap-2 text-blue-700 font-bold text-base" id="privacy-modal-title">
                                <ShieldCheck className="w-5 h-5 text-blue-600" />
                                Location Tracking & Privacy Policy
                            </div>
                            <button
                                onClick={() => setShowPrivacyModal(false)}
                                className="text-slate-400 hover:text-slate-600 p-1 rounded-lg hover:bg-slate-100 transition-colors"
                                aria-label="Close dialog"
                            >
                                <X className="w-5 h-5" />
                            </button>
                        </div>

                        <div className="space-y-3 text-xs text-slate-600 leading-relaxed max-h-80 overflow-y-auto pr-1">
                            <div className="flex items-start gap-2.5 p-3 rounded-xl bg-blue-50/70 border border-blue-100 text-blue-900">
                                <CheckCircle2 className="w-4 h-4 text-blue-600 flex-shrink-0 mt-0.5" />
                                <div>
                                    <strong className="block font-semibold">Strictly Active-Duty Only</strong>
                                    Location is recorded exclusively between an authorized punch-in and punch-out. Tracking terminates automatically the moment you punch out.
                                </div>
                            </div>

                            <div className="flex items-start gap-2.5 p-3 rounded-xl bg-slate-50 border border-slate-200 text-slate-800">
                                <ShieldCheck className="w-4 h-4 text-emerald-600 flex-shrink-0 mt-0.5" />
                                <div>
                                    <strong className="block font-semibold">Admin-Restricted Access</strong>
                                    Only authorized campus administrators can review duty location status. Other staff members cannot view your coordinates.
                                </div>
                            </div>

                            <div className="flex items-start gap-2.5 p-3 rounded-xl bg-slate-50 border border-slate-200 text-slate-800">
                                <WifiOff className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
                                <div>
                                    <strong className="block font-semibold">Offline Buffering</strong>
                                    If network connectivity is temporarily interrupted, permitted fixes are securely queued on your device and synced automatically upon reconnection.
                                </div>
                            </div>

                            <div className="text-[11px] text-slate-500 pt-1">
                                <strong>Battery notice:</strong> On Android devices, disable aggressive battery optimization for this app in your device Settings to ensure uninterrupted attendance recording while your screen is locked.
                            </div>
                        </div>

                        <div className="pt-2 flex items-center justify-end gap-2">
                            {Capacitor.isNativePlatform() && (
                                <button
                                    onClick={handleOpenSettings}
                                    className="px-3.5 py-2 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-xl transition-colors"
                                >
                                    Device Settings
                                </button>
                            )}
                            <button
                                onClick={() => setShowPrivacyModal(false)}
                                className="px-4 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-xl shadow-sm transition-colors"
                            >
                                Understood
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </>
    );
};

export default LocationTracker;

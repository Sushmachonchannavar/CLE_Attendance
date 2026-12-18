import { useEffect, useRef } from 'react';
import { getBaseURL } from '../utils/api';

/**
 * Subscribes to backend Server-Sent Events (/attendance/stream) so Admin & Principal
 * views refresh immediately upon punch-in/punch-out (manual or automatic) without manual reload.
 */
export const useAttendanceSync = ({ enabled = true, onUpdate }) => {
    const callbackRef = useRef(onUpdate);
    callbackRef.current = onUpdate;

    useEffect(() => {
        if (!enabled) return undefined;

        let cancelled = false;
        let controller = null;
        let reconnectTimer = null;

        const connect = async () => {
            if (cancelled) return;
            const token = localStorage.getItem('token');
            if (!token) return;

            controller = new AbortController();
            try {
                const response = await fetch(`${getBaseURL()}/attendance/stream`, {
                    method: 'GET',
                    headers: {
                        Accept: 'text/event-stream',
                        Authorization: `Bearer ${token}`
                    },
                    credentials: 'include',
                    signal: controller.signal
                });

                if (!response.ok || !response.body) {
                    throw new Error(`SSE stream returned ${response.status}`);
                }

                const reader = response.body.getReader();
                const decoder = new TextDecoder();
                let buffer = '';

                while (!cancelled) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    buffer += decoder.decode(value, { stream: true });

                    let sepIndex;
                    while ((sepIndex = buffer.indexOf('\n\n')) !== -1) {
                        const rawEvent = buffer.slice(0, sepIndex);
                        buffer = buffer.slice(sepIndex + 2);

                        if (!rawEvent || rawEvent.startsWith(':')) continue;
                        const lines = rawEvent.split('\n');
                        let eventName = 'message';
                        let dataStr = '';
                        for (const line of lines) {
                            if (line.startsWith('event:')) {
                                eventName = line.slice(6).trim();
                            } else if (line.startsWith('data:')) {
                                dataStr += line.slice(5).trim();
                            }
                        }

                        if (eventName === 'attendance-updated' && dataStr) {
                            try {
                                const parsed = JSON.parse(dataStr);
                                callbackRef.current?.(parsed);
                            } catch {
                                callbackRef.current?.({});
                            }
                        }
                    }
                }
            } catch (err) {
                if (cancelled || err?.name === 'AbortError') return;
            }

            if (!cancelled) {
                reconnectTimer = setTimeout(connect, 5000);
            }
        };

        connect();

        return () => {
            cancelled = true;
            if (reconnectTimer) clearTimeout(reconnectTimer);
            if (controller) {
                try {
                    controller.abort();
                } catch {
                    // ignore abort cleanup errors
                }
            }
        };
    }, [enabled]);
};

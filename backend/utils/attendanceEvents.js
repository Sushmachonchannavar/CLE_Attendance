const EventEmitter = require('events');

const emitter = new EventEmitter();
emitter.setMaxListeners(100);

function emitAttendanceUpdate(payload) {
    try {
        emitter.emit('attendance-updated', {
            ...payload,
            emittedAt: new Date().toISOString()
        });
    } catch (err) {
        console.warn('[SSE] Failed to emit attendance update:', err.message);
    }
}

function subscribeAttendanceUpdates(listener) {
    emitter.on('attendance-updated', listener);
    return () => {
        emitter.off('attendance-updated', listener);
    };
}

module.exports = {
    emitAttendanceUpdate,
    subscribeAttendanceUpdates
};

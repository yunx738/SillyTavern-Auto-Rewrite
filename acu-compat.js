// Compatibility bridge for 龙血玄黄·数据库 (AlbusKen/shujuku / AutoCardUpdaterAPI).
// Uses only documented public AutoCardUpdaterAPI methods and preserves exact
// TavernDB_ACU_* object references required by native-swipe-table.ts.

const LEASE_KEY = 'acuLease';
const LEASED_TOGGLES = ['autoUpdateEnabled', 'worldSimulationPageEnabled'];

export function getAcuApi() {
    if (globalThis.AutoCardUpdaterAPI && typeof globalThis.AutoCardUpdaterAPI === 'object') {
        return globalThis.AutoCardUpdaterAPI;
    }
    for (const candidate of ['top', 'parent']) {
        try {
            const win = globalThis[candidate];
            if (win && win !== globalThis && win.AutoCardUpdaterAPI && typeof win.AutoCardUpdaterAPI === 'object') {
                return win.AutoCardUpdaterAPI;
            }
        } catch {
            // Cross-origin frame access is safely ignored.
        }
    }
    return null;
}

export function acuBusy() {
    try {
        return Boolean(getAcuApi()?.isTableFillInProgress?.());
    } catch {
        return false;
    }
}

export function isAcuField(key) {
    return typeof key === 'string' && (key.startsWith('TavernDB_ACU_') || key.startsWith('_acu_'));
}

export function captureLiveAcuFields(message) {
    const fields = new Map();
    if (!message || typeof message !== 'object') return fields;
    for (const key of Object.keys(message)) {
        if (isAcuField(key)) fields.set(key, message[key]);
    }
    return fields;
}

export function restoreLiveAcuFields(target, liveFields) {
    if (!target || typeof target !== 'object') return;
    for (const key of Object.keys(target)) {
        if (isAcuField(key) && !liveFields?.has(key)) delete target[key];
    }
    if (!liveFields) return;
    for (const [key, value] of liveFields) {
        target[key] = value;
    }
}

function readLease(store) {
    const raw = store?.[LEASE_KEY];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const lease = {};
    for (const key of LEASED_TOGGLES) {
        if (raw[key] === true) lease[key] = true;
    }
    return Object.keys(lease).length ? lease : null;
}

export function suppressAcuFirstPass(store, saveStore) {
    if (!store || typeof store !== 'object') return false;
    const api = getAcuApi();
    const features = api?.features;
    if (typeof features?.getAll !== 'function' || typeof features?.set !== 'function') return false;

    const existing = readLease(store);
    let current;
    try {
        current = features.getAll();
    } catch (error) {
        console.warn('[Auto Rewrite] Failed to read AutoCardUpdaterAPI.features', error);
        return Boolean(existing);
    }
    const nextLease = { ...(existing ?? {}) };
    let changedLease = false;

    for (const key of LEASED_TOGGLES) {
        if (current?.[key] === true) {
            try {
                features.set(key, false);
                if (!nextLease[key]) {
                    nextLease[key] = true;
                    changedLease = true;
                }
            } catch (error) {
                console.warn(`[Auto Rewrite] Failed to suppress ACU toggle ${key}`, error);
            }
        }
    }

    if (!Object.keys(nextLease).length) return false;
    if (changedLease || !existing) {
        store[LEASE_KEY] = nextLease;
        saveStore?.();
    }
    return true;
}

export function releaseAcuLease(store, saveStore) {
    const lease = readLease(store);
    if (!lease) {
        if (store && Object.hasOwn(store, LEASE_KEY)) {
            delete store[LEASE_KEY];
            saveStore?.();
        }
        return { restoredAutoUpdate: false, pending: false };
    }
    const api = getAcuApi();
    const features = api?.features;
    if (typeof features?.set !== 'function') {
        // Keep the persisted receipt so recovery retries once ACU mounts.
        return { restoredAutoUpdate: false, pending: true };
    }

    const remaining = {};
    let restoredAutoUpdate = false;
    for (const key of LEASED_TOGGLES) {
        if (!lease[key]) continue;
        try {
            features.set(key, true);
            if (key === 'autoUpdateEnabled') restoredAutoUpdate = true;
        } catch (error) {
            console.warn(`[Auto Rewrite] Failed to restore ACU toggle ${key}`, error);
            remaining[key] = true;
        }
    }

    if (Object.keys(remaining).length) {
        store[LEASE_KEY] = remaining;
        saveStore?.();
        return { restoredAutoUpdate, pending: true };
    }
    delete store[LEASE_KEY];
    saveStore?.();
    return { restoredAutoUpdate, pending: false };
}

export function subscribeAcuActivity(onChange) {
    let boundApi = null;
    let disposed = false;
    const handler = () => {
        if (!disposed) onChange?.();
    };
    const ensureBound = () => {
        if (disposed) return;
        const api = getAcuApi();
        if (!api || api === boundApi) return;
        unbind();
        try {
            api.registerTableFillStartCallback?.(handler);
            api.registerTableUpdateCallback?.(handler);
            boundApi = api;
        } catch {
            boundApi = null;
        }
    };
    const unbind = () => {
        if (!boundApi) return;
        try {
            boundApi.unregisterTableFillStartCallback?.(handler);
            boundApi.unregisterTableUpdateCallback?.(handler);
        } catch { /* Ignore teardown errors. */ }
        boundApi = null;
    };
    ensureBound();
    const dispose = () => {
        disposed = true;
        unbind();
    };
    dispose.rebind = ensureBound;
    return dispose;
}

export async function triggerAcuFallbackUpdate() {
    const api = getAcuApi();
    if (typeof api?.triggerUpdate !== 'function') return false;
    try {
        if (typeof api.features?.getAll === 'function' && api.features.getAll()?.autoUpdateEnabled === false) {
            return false;
        }
        return Boolean(await api.triggerUpdate());
    } catch (error) {
        console.warn('[Auto Rewrite] Fallback ACU triggerUpdate failed', error);
        return false;
    }
}

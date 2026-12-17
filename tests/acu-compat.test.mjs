import assert from 'node:assert/strict';
import test from 'node:test';
import { createMockAcuApi, resetMockStHost } from './st-mock.mjs';

const {
    acuBusy,
    captureLiveAcuFields,
    getAcuApi,
    isAcuField,
    releaseAcuLease,
    restoreLiveAcuFields,
    subscribeAcuActivity,
} = await import('../acu-compat.js');

test('releaseAcuLease keeps persisted legacy receipt when AutoCardUpdaterAPI is not mounted yet, then heals once mounted', () => {
    resetMockStHost();
    delete globalThis.AutoCardUpdaterAPI;
    delete globalThis.top;
    let saved = 0;
    const store = { acuLease: { autoUpdateEnabled: true, worldSimulationPageEnabled: true } };

    assert.deepEqual(releaseAcuLease(store, () => { saved += 1; }), { restoredAutoUpdate: false, pending: true });
    assert.deepEqual(store.acuLease, { autoUpdateEnabled: true, worldSimulationPageEnabled: true });
    assert.equal(saved, 0);

    const api = createMockAcuApi({ autoUpdateEnabled: false, worldSimulationPageEnabled: false });
    globalThis.AutoCardUpdaterAPI = api;
    assert.deepEqual(releaseAcuLease(store, () => { saved += 1; }), { restoredAutoUpdate: true, pending: false });
    assert.equal(api._state.autoUpdateEnabled, true);
    assert.equal(api._state.worldSimulationPageEnabled, true);
    assert.equal(store.acuLease, undefined);
    assert.equal(saved, 1);
});

test('getAcuApi falls back to top window safely even when cross-origin throws', () => {
    resetMockStHost();
    delete globalThis.AutoCardUpdaterAPI;
    const topApi = createMockAcuApi();
    globalThis.top = { AutoCardUpdaterAPI: topApi };
    assert.equal(getAcuApi(), topApi);

    Object.defineProperty(globalThis, 'top', {
        configurable: true,
        get() { throw new DOMException('Blocked cross-origin', 'SecurityError'); },
    });
    assert.equal(getAcuApi(), null);
    delete globalThis.top;
});

test('restoreLiveAcuFields preserves exact object identity and removes stale ACU keys from original clone', () => {
    assert.equal(isAcuField('TavernDB_ACU_NativeSwipeState'), true);
    assert.equal(isAcuField('_acu_local_template_base_state_seeded'), true);
    assert.equal(isAcuField('extra'), false);

    const liveArchive = { '': { version: 2, activeBody: 'B' } };
    const source = { mes: 'B', TavernDB_ACU_NativeSwipeState: liveArchive };
    const snap = captureLiveAcuFields(source);

    source.TavernDB_ACU_NativeSwipeState = { cloned: true };
    source.TavernDB_ACU_IsolatedData = { staleDraftA: true };

    restoreLiveAcuFields(source, snap);
    assert.strictEqual(source.TavernDB_ACU_NativeSwipeState, liveArchive);
    assert.equal('TavernDB_ACU_IsolatedData' in source, false);
});

test('acuBusy and subscribeAcuActivity coordinate with AutoCardUpdaterAPI without mutating settings', () => {
    resetMockStHost();
    const api = createMockAcuApi();
    globalThis.AutoCardUpdaterAPI = api;

    let notifications = 0;
    const unsubscribe = subscribeAcuActivity(() => { notifications += 1; });
    assert.equal(acuBusy(), false);

    api._setFilling(true);
    assert.equal(acuBusy(), true);
    assert.equal(notifications, 1);

    api._setFilling(false);
    assert.equal(acuBusy(), false);
    assert.equal(notifications, 2);

    unsubscribe();
    assert.deepEqual(api._listenerCounts, { fillStart: 0, update: 0 });
});

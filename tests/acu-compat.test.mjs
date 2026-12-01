import assert from 'node:assert/strict';
import test from 'node:test';
import { createMockAcuApi, resetMockStHost } from './st-mock.mjs';
import {
    acuBusy,
    captureLiveAcuFields,
    getAcuApi,
    isAcuField,
    releaseAcuLease,
    restoreLiveAcuFields,
    subscribeAcuActivity,
    suppressAcuFirstPass,
    triggerAcuFallbackUpdate,
} from '../acu-compat.js';

test('suppressAcuFirstPass only leases switches that were true and restores exact state', () => {
    resetMockStHost();
    const api = createMockAcuApi({ autoUpdateEnabled: true, worldSimulationPageEnabled: false });
    globalThis.AutoCardUpdaterAPI = api;
    let saved = 0;
    const store = {};

    assert.equal(suppressAcuFirstPass(store, () => { saved += 1; }), true);
    assert.equal(api._state.autoUpdateEnabled, false);
    assert.equal(api._state.worldSimulationPageEnabled, false);
    assert.deepEqual(store.acuLease, { autoUpdateEnabled: true });
    assert.equal(saved, 1);

    const res = releaseAcuLease(store, () => { saved += 1; });
    assert.deepEqual(res, { restoredAutoUpdate: true, pending: false });
    assert.equal(api._state.autoUpdateEnabled, true);
    assert.equal(api._state.worldSimulationPageEnabled, false);
    assert.equal(store.acuLease, undefined);
    assert.equal(saved, 2);
});

test('suppressAcuFirstPass does not enable autoUpdateEnabled if user originally turned it off', () => {
    resetMockStHost();
    const api = createMockAcuApi({ autoUpdateEnabled: false, worldSimulationPageEnabled: false });
    globalThis.AutoCardUpdaterAPI = api;
    const store = {};

    assert.equal(suppressAcuFirstPass(store), false);
    assert.equal(store.acuLease, undefined);
    assert.deepEqual(releaseAcuLease(store), { restoredAutoUpdate: false, pending: false });
    assert.equal(api._state.autoUpdateEnabled, false);
});

test('releaseAcuLease keeps persisted receipt when AutoCardUpdaterAPI is not mounted yet, then recovers once mounted', () => {
    resetMockStHost();
    delete globalThis.AutoCardUpdaterAPI;
    delete globalThis.top;
    const store = { acuLease: { autoUpdateEnabled: true, worldSimulationPageEnabled: true } };

    assert.deepEqual(releaseAcuLease(store), { restoredAutoUpdate: false, pending: true });
    assert.deepEqual(store.acuLease, { autoUpdateEnabled: true, worldSimulationPageEnabled: true });

    const api = createMockAcuApi({ autoUpdateEnabled: false, worldSimulationPageEnabled: false });
    globalThis.AutoCardUpdaterAPI = api;
    assert.deepEqual(releaseAcuLease(store), { restoredAutoUpdate: true, pending: false });
    assert.equal(api._state.autoUpdateEnabled, true);
    assert.equal(api._state.worldSimulationPageEnabled, true);
    assert.equal(store.acuLease, undefined);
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

    // Simulate commitInplace assigning cloned/stale original fields onto source
    source.TavernDB_ACU_NativeSwipeState = { cloned: true };
    source.TavernDB_ACU_IsolatedData = { staleDraftA: true };

    restoreLiveAcuFields(source, snap);
    assert.strictEqual(source.TavernDB_ACU_NativeSwipeState, liveArchive);
    assert.equal('TavernDB_ACU_IsolatedData' in source, false);
});

test('acuBusy, subscribeAcuActivity, and triggerAcuFallbackUpdate coordinate with AutoCardUpdaterAPI', async () => {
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

    assert.equal(await triggerAcuFallbackUpdate(), true);
    assert.equal(api._triggerUpdateCalls, 1);

    unsubscribe();
    assert.deepEqual(api._listenerCounts, { fillStart: 0, update: 0 });
});

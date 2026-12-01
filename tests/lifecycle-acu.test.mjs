import assert from 'node:assert/strict';
import test from 'node:test';
import { createMockAcuApi, resetMockStHost } from './st-mock.mjs';

globalThis.__USE_STUB_UI__ = true;
resetMockStHost();
const { enable, disable } = await import('../index.js');

const tick = (ms = 25) => new Promise(resolve => setTimeout(resolve, ms));

function installShujukuReplica(ctx, acuApi) {
    let autoFillEpoch = 0;
    const completedFills = [];
    const cancelledFills = [];
    const skippedFills = [];
    const simulations = [];

    ctx.eventSource.on(ctx.eventTypes.MESSAGE_SWIPED, () => {
        autoFillEpoch += 1;
    });
    ctx.eventSource.on(ctx.eventTypes.GENERATION_STOPPED, () => {
        autoFillEpoch += 1;
    });
    ctx.eventSource.on(ctx.eventTypes.MESSAGE_RECEIVED, (id, type) => {
        const capturedEpoch = autoFillEpoch;
        setTimeout(() => {
            if (capturedEpoch !== autoFillEpoch) {
                cancelledFills.push({ id, type });
                return;
            }
            if (!acuApi._state.autoUpdateEnabled) {
                skippedFills.push({ id, type, body: ctx.chat[id]?.mes });
                return;
            }
            completedFills.push({ id, type, body: ctx.chat[id]?.mes });
        }, 0);
    });
    ctx.eventSource.on(ctx.eventTypes.GENERATION_ENDED, id => {
        setTimeout(() => {
            if (acuApi._state.worldSimulationPageEnabled && Number.isInteger(id)) {
                simulations.push({ id, body: ctx.chat[id]?.mes });
            }
        }, 0);
    });

    return { completedFills, cancelledFills, skippedFills, simulations };
}

test('auto rewrite skips ACU table fill & simulation on first draft and fills ONLY rewritten swipe', async t => {
    t.after(() => disable());
    disable();
    const ctx = resetMockStHost();
    const acuApi = createMockAcuApi({ autoUpdateEnabled: true, worldSimulationPageEnabled: true });
    globalThis.AutoCardUpdaterAPI = acuApi;
    const tracker = installShujukuReplica(ctx, acuApi);

    ctx.extensionSettings.rewrite_writer = { auto: true, feedback: '请重写本段' };
    const userMsg = { name: 'User', is_user: true, is_system: false, mes: '出发' };
    ctx.chat = [userMsg];

    ctx._onSwipeTo = async opts => {
        const msg = ctx.chat[opts.forceMesId];
        // Native ST swipe.to sets swipe_id to target slot and emits MESSAGE_SWIPED before generating
        msg.swipe_id = opts.forceSwipeId;
        await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_SWIPED, opts.forceMesId);
        assert.equal(acuApi._state.autoUpdateEnabled, true, 'autoUpdateEnabled must be restored before rewrite generation');
        assert.equal(acuApi._state.worldSimulationPageEnabled, true, 'worldSimulationPageEnabled must be restored before rewrite generation');
        await ctx.eventSource.emit(ctx.eventTypes.GENERATION_STARTED, 'swipe', {}, false);
        msg.mes = '重写后的定稿正文B';
        msg.swipes[opts.forceSwipeId] = '重写后的定稿正文B';
        msg.swipe_info[opts.forceSwipeId] = { send_date: 't1', extra: {} };
        const archiveRef = { '': { version: 2, activeBody: '重写后的定稿正文B', entries: [] } };
        msg.TavernDB_ACU_NativeSwipeState = archiveRef;
        ctx._expectedArchiveRef = archiveRef;
        await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_RECEIVED, opts.forceMesId, 'swipe');
        await ctx.eventSource.emit(ctx.eventTypes.GENERATION_ENDED, opts.forceMesId);
    };

    enable();

    // Round 1: User sends message -> Draft A arrives
    await ctx.eventSource.emit(ctx.eventTypes.GENERATION_STARTED, 'normal', {}, false);
    assert.equal(acuApi._state.autoUpdateEnabled, false, 'first pass must suppress ACU autoUpdateEnabled');
    assert.equal(acuApi._state.worldSimulationPageEnabled, false, 'first pass must suppress ACU worldSimulationPageEnabled');

    const draftMsg = {
        name: 'Char',
        is_user: false,
        is_system: false,
        mes: '第一遍草稿A',
        swipes: ['第一遍草稿A'],
        swipe_id: 0,
        swipe_info: [{ send_date: 't0', extra: {} }],
        extra: {},
    };
    ctx.chat.push(draftMsg);
    await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_RECEIVED, 1, 'normal');
    await ctx.eventSource.emit(ctx.eventTypes.GENERATION_ENDED, 1);

    // Wait for scheduler + automatic rewrite + setTimeout(0) receivers
    await tick(80);

    assert.equal(tracker.skippedFills.length, 1);
    assert.equal(tracker.skippedFills[0].body, '第一遍草稿A');
    assert.equal(tracker.cancelledFills.length, 0);
    assert.equal(tracker.completedFills.length, 1);
    assert.equal(tracker.completedFills[0].body, '重写后的定稿正文B');
    assert.equal(tracker.simulations.length, 1);
    assert.equal(tracker.simulations[0].body, '重写后的定稿正文B');
    assert.strictEqual(draftMsg.TavernDB_ACU_NativeSwipeState, ctx._expectedArchiveRef);
    assert.equal(ctx.extensionSettings.rewrite_writer.acuLease, undefined);
    disable();
});

test('ACU suppression lease is immediately restored when queued auto rewrite is cancelled by edit, stop, chat change, or toggle off', async t => {
    t.after(() => disable());
    disable();
    const ctx = resetMockStHost();
    const acuApi = createMockAcuApi({ autoUpdateEnabled: true, worldSimulationPageEnabled: false });
    globalThis.AutoCardUpdaterAPI = acuApi;
    ctx.extensionSettings.rewrite_writer = { auto: true, feedback: '请重写本段' };
    ctx.chat = [{ name: 'User', is_user: true, is_system: false, mes: '你好' }];

    enable();

    // 1. Stopped during first-pass generation
    await ctx.eventSource.emit(ctx.eventTypes.GENERATION_STARTED, 'normal', {}, false);
    assert.equal(acuApi._state.autoUpdateEnabled, false);
    await ctx.eventSource.emit(ctx.eventTypes.GENERATION_STOPPED);
    assert.equal(acuApi._state.autoUpdateEnabled, true);

    // 2. Cancelled by MESSAGE_EDITED while pending
    await ctx.eventSource.emit(ctx.eventTypes.GENERATION_STARTED, 'normal', {}, false);
    assert.equal(acuApi._state.autoUpdateEnabled, false);
    ctx.chat.push({ name: 'Char', is_user: false, is_system: false, mes: '初稿', swipes: ['初稿'], swipe_id: 0, extra: {} });
    // Hold queue with busy state so pending stays queued
    globalThis.__ST_HOST_STATE__.pendingAttachment = true;
    await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_RECEIVED, 1, 'normal');
    await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_EDITED, 1);
    assert.equal(acuApi._state.autoUpdateEnabled, true);
    globalThis.__ST_HOST_STATE__.pendingAttachment = false;

    // 3. Cancelled by toggling auto off
    await ctx.eventSource.emit(ctx.eventTypes.GENERATION_STARTED, 'normal', {}, false);
    assert.equal(acuApi._state.autoUpdateEnabled, false);
    globalThis.__LAST_REWRITE_UI_OPTS__.onAuto(false);
    assert.equal(acuApi._state.autoUpdateEnabled, true);
    disable();
});

test('crashed acuLease recovers on APP_READY when AutoCardUpdaterAPI mounts after extension startup, and acuBusy blocks rewrite/jump', async t => {
    t.after(() => disable());
    disable();
    const ctx = resetMockStHost();
    delete globalThis.AutoCardUpdaterAPI;
    ctx.extensionSettings.rewrite_writer = {
        auto: true,
        feedback: '请重写',
        acuLease: { autoUpdateEnabled: true },
    };
    ctx.chat = [
        { name: 'User', is_user: true, is_system: false, mes: '你好' },
        { name: 'Char', is_user: false, is_system: false, mes: '回复', swipes: ['回复'], swipe_id: 0, extra: {} },
    ];

    enable();
    // ACU not mounted yet -> receipt preserved
    assert.deepEqual(ctx.extensionSettings.rewrite_writer.acuLease, { autoUpdateEnabled: true });

    // ACU mounts before APP_READY
    const acuApi = createMockAcuApi({ autoUpdateEnabled: false });
    globalThis.AutoCardUpdaterAPI = acuApi;
    await ctx.eventSource.emit(ctx.eventTypes.APP_READY);
    assert.equal(acuApi._state.autoUpdateEnabled, true);
    assert.equal(ctx.extensionSettings.rewrite_writer.acuLease, undefined);

    // Table fill in progress -> blocker reports '正在更新数据库表格'
    acuApi._setFilling(true);
    const v = globalThis.__LAST_REWRITE_UI_OPTS__.getView();
    assert.equal(v.blocker, '正在更新数据库表格');
    assert.equal(v.canRewrite, false);
    acuApi._setFilling(false);
    assert.equal(globalThis.__LAST_REWRITE_UI_OPTS__.getView().blocker, '');
    disable();
});

test('non-inplace fallback rewrite suppresses temporary floors and triggers AutoCardUpdaterAPI.triggerUpdate once after collapse', async t => {
    t.after(() => disable());
    disable();
    const ctx = resetMockStHost({ mainApi: 'kobold' }); // Forces fallback (!canRewriteInplace())
    const acuApi = createMockAcuApi({ autoUpdateEnabled: true });
    globalThis.AutoCardUpdaterAPI = acuApi;
    const tracker = installShujukuReplica(ctx, acuApi);

    ctx.extensionSettings.rewrite_writer = { auto: true, feedback: '请重写' };
    ctx.chat = [{ name: 'User', is_user: true, is_system: false, mes: '测试降级' }];

    ctx._onGenerate = async (_type, opts) => {
        assert.equal(opts?.automatic_trigger, true);
        assert.equal(acuApi._state.autoUpdateEnabled, false, 'fallback temporary generation must keep ACU autoUpdate suppressed');
        const tempReply = { name: 'Char', is_user: false, is_system: false, mes: '降级重写定稿B', extra: {} };
        ctx.chat.push(tempReply);
        await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_RECEIVED, ctx.chat.length - 1, 'normal');
        await ctx.eventSource.emit(ctx.eventTypes.GENERATION_ENDED, ctx.chat.length - 1);
    };

    enable();

    await ctx.eventSource.emit(ctx.eventTypes.GENERATION_STARTED, 'normal', {}, false);
    ctx.chat.push({ name: 'Char', is_user: false, is_system: false, mes: '降级初稿A', swipes: ['降级初稿A'], swipe_id: 0, extra: {} });
    await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_RECEIVED, 1, 'normal');
    await ctx.eventSource.emit(ctx.eventTypes.GENERATION_ENDED, 1);

    await tick(100);

    assert.equal(ctx.chat.length, 2);
    assert.equal(ctx.chat[1].mes, '降级重写定稿B');
    assert.equal(acuApi._state.autoUpdateEnabled, true);
    assert.equal(tracker.completedFills.length, 0, 'neither draft A nor deleted temporary floor should run raw MESSAGE_RECEIVED fill');
    assert.equal(acuApi._triggerUpdateCalls, 1, 'fallback collapse must trigger ACU triggerUpdate once on settled chat');
    disable();
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { createMockAcuApi, resetMockStHost } from './st-mock.mjs';

globalThis.__USE_STUB_UI__ = true;
resetMockStHost();
const { enable, disable } = await import('../index.js');

const tick = (ms = 25) => new Promise(resolve => setTimeout(resolve, ms));

test('auto rewrite never mutates ACU settings toggles and preserves TavernDB_ACU_* object identity on commitInplace', async t => {
    t.after(() => disable());
    disable();
    const ctx = resetMockStHost();
    const acuApi = createMockAcuApi({ autoUpdateEnabled: true, worldSimulationPageEnabled: true });
    let setCalls = 0;
    const origSet = acuApi.features.set;
    acuApi.features.set = (...args) => {
        setCalls += 1;
        return origSet(...args);
    };
    globalThis.AutoCardUpdaterAPI = acuApi;

    ctx.extensionSettings.rewrite_writer = { auto: true, feedback: '请重写本段' };
    ctx.chat = [{ name: 'User', is_user: true, is_system: false, mes: '出发' }];

    let settlementSwipes = 0;
    ctx._onSwipeTo = async opts => {
        const msg = ctx.chat[opts.forceMesId];
        msg.swipe_id = opts.forceSwipeId;
        await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_SWIPED, opts.forceMesId);
        await ctx.eventSource.emit(ctx.eventTypes.GENERATION_STARTED, 'swipe', {}, false);
        msg.mes = '重写后的定稿正文B';
        msg.swipes[opts.forceSwipeId] = '重写后的定稿正文B';
        msg.swipe_info[opts.forceSwipeId] = { send_date: 't1', extra: {} };
        const archiveRef = { '': { version: 2, activeBody: '重写后的定稿正文B', entries: [] } };
        msg.TavernDB_ACU_NativeSwipeState = archiveRef;
        ctx._expectedArchiveRef = archiveRef;
        await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_RECEIVED, opts.forceMesId, 'swipe');
        await ctx.eventSource.emit(ctx.eventTypes.GENERATION_ENDED, opts.forceMesId);
        ctx.eventSource.on(ctx.eventTypes.MESSAGE_SWIPED, () => { settlementSwipes += 1; });
    };

    enable();

    await ctx.eventSource.emit(ctx.eventTypes.GENERATION_STARTED, 'normal', {}, false);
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

    await tick(80);

    assert.equal(setCalls, 0, 'Auto-Rewrite must not call features.set during normal/rewrite turns');
    assert.equal(settlementSwipes, 0, 'commitInplace must not emit trailing MESSAGE_SWIPED after native swipe');
    assert.strictEqual(draftMsg.TavernDB_ACU_NativeSwipeState, ctx._expectedArchiveRef);
    assert.equal(draftMsg.extra?.auto_rewrite_revision?.rewrittenSwipe, 1);
    disable();
});

test('legacy acuLease heals on APP_READY and acuBusy blocks manual rewrite while table fill is running', async t => {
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
    assert.deepEqual(ctx.extensionSettings.rewrite_writer.acuLease, { autoUpdateEnabled: true });

    const acuApi = createMockAcuApi({ autoUpdateEnabled: false });
    globalThis.AutoCardUpdaterAPI = acuApi;
    await ctx.eventSource.emit(ctx.eventTypes.APP_READY);
    assert.equal(acuApi._state.autoUpdateEnabled, true);
    assert.equal(ctx.extensionSettings.rewrite_writer.acuLease, undefined);

    acuApi._setFilling(true);
    const v = globalThis.__LAST_REWRITE_UI_OPTS__.getView();
    assert.equal(v.blocker, '正在更新数据库表格');
    assert.equal(v.canRewrite, false);
    acuApi._setFilling(false);
    assert.equal(globalThis.__LAST_REWRITE_UI_OPTS__.getView().blocker, '');
    disable();
});

test('quiet and automatic_trigger GENERATION_STARTED do not cancel pending rewrite or clear cycle eligibility', async t => {
    t.after(() => disable());
    disable();
    const ctx = resetMockStHost();
    delete globalThis.AutoCardUpdaterAPI;
    ctx.extensionSettings.rewrite_writer = { auto: true, feedback: '请重写本段' };
    ctx.chat = [{ name: 'User', is_user: true, is_system: false, mes: '出发' }];
    let swipeCount = 0;
    ctx._onSwipeTo = async opts => {
        swipeCount += 1;
        const msg = ctx.chat[opts.forceMesId];
        msg.swipe_id = opts.forceSwipeId;
        await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_SWIPED, opts.forceMesId);
        await ctx.eventSource.emit(ctx.eventTypes.GENERATION_STARTED, 'swipe', {}, false);
        msg.mes = '重写后的定稿B';
        msg.swipes[opts.forceSwipeId] = '重写后的定稿B';
        msg.swipe_info[opts.forceSwipeId] = { send_date: 't1', extra: {} };
        await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_RECEIVED, opts.forceMesId, 'swipe');
        await ctx.eventSource.emit(ctx.eventTypes.GENERATION_ENDED, opts.forceMesId);
    };

    enable();
    await ctx.eventSource.emit(ctx.eventTypes.GENERATION_STARTED, 'normal', {}, false);
    // Background quiet/automatic generation fires during main reply.
    await ctx.eventSource.emit(ctx.eventTypes.GENERATION_STARTED, 'quiet', { quiet_prompt: 'oracle' }, false);
    await ctx.eventSource.emit(ctx.eventTypes.GENERATION_STARTED, 'normal', { automatic_trigger: true }, false);
    assert.equal(globalThis.AutoRewriteAPI.isAutoEnabled(), true);

    const draft = {
        name: 'Char',
        is_user: false,
        is_system: false,
        mes: '初稿A',
        swipes: ['初稿A'],
        swipe_id: 0,
        swipe_info: [{ send_date: 't0', extra: {} }],
        extra: {},
    };
    ctx.chat.push(draft);
    await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_RECEIVED, 1, 'normal');
    assert.equal(globalThis.AutoRewriteAPI.isPendingForMessage(1), true);

    // Background quiet generation fires before drainQueue finishes.
    await ctx.eventSource.emit(ctx.eventTypes.GENERATION_STARTED, 'quiet', { quiet_prompt: 'lore' }, false);
    assert.equal(globalThis.AutoRewriteAPI.isPendingForMessage(1), true);

    const events = [];
    const unsubscribe = globalThis.AutoRewriteAPI.subscribe(payload => events.push(payload));
    t.after(() => unsubscribe());

    await ctx.eventSource.emit(ctx.eventTypes.GENERATION_ENDED, 1);
    await tick(80);

    assert.equal(swipeCount, 1);
    assert.equal(events.some(ev => !ev.pending && !ev.running && !ev.settled), false,
        'drainQueue -> rewrite must not emit transient idle blip before running starts');
    disable();
});

test('composer input skips ui refresh during IME composition and unchanged busy state', async t => {
    t.after(() => disable());
    disable();
    const ctx = resetMockStHost();
    const origGetEl = globalThis.document.getElementById;
    const textarea = { value: '' };
    globalThis.document.getElementById = id => (id === 'send_textarea' ? textarea : origGetEl?.(id) ?? null);
    t.after(() => { globalThis.document.getElementById = origGetEl; });

    const handlers = [];
    const jq = fn => {
        if (typeof fn === 'function') return jq;
        return {
            on(events, selector, handler) {
                for (const ev of events.split(/\s+/)) {
                    handlers.push({ ev, selector, handler });
                }
                return this;
            },
            off() { return this; },
            append() { return this; },
            remove() { return this; },
        };
    };
    globalThis.jQuery = jq;
    globalThis.$ = jq;

    enable();
    let refreshes = 0;
    const origGetView = globalThis.__LAST_REWRITE_UI_OPTS__.getView;
    globalThis.__LAST_REWRITE_UI_OPTS__.getView = () => {
        refreshes += 1;
        return origGetView();
    };
    const trigger = (evName, selector, event = {}) => {
        for (const h of handlers) {
            if (h.ev === evName && h.selector.split(',').map(s => s.trim()).includes(selector)) {
                h.handler(event);
            }
        }
    };

    textarea.value = '你';
    trigger('input.autoRewriteComposer', '#send_textarea', { originalEvent: { isComposing: true } });
    assert.equal(refreshes, 0, 'IME composing input must not refresh UI');

    trigger('compositionend.autoRewriteComposer', '#send_textarea');
    assert.equal(refreshes, 1, 'compositionend with empty->non-empty flip must refresh once');

    textarea.value = '你好世界';
    trigger('input.autoRewriteComposer', '#send_textarea', { originalEvent: { isComposing: false } });
    assert.equal(refreshes, 1, 'non-empty->non-empty typing must skip refresh');

    textarea.value = '';
    trigger('input.autoRewriteComposer', '#send_textarea', { originalEvent: { isComposing: false } });
    assert.equal(refreshes, 2, 'non-empty->empty clear must refresh once');

    trigger('change.autoRewriteComposer', '#file_form_input');
    assert.equal(refreshes, 3, 'attachment change must always refresh');
    disable();
});

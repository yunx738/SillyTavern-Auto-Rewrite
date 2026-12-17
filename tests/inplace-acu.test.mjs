import assert from 'node:assert/strict';
import test from 'node:test';
import { resetMockStHost } from './st-mock.mjs';

const { prepareInplace, commitInplace } = await import('../inplace-rewrite.js');
const { collapse, remember, TEMP } = await import('../revisions.js');

test('commitInplace on native swipe preserves exact ACU object references, drops rolled-back draft ACU fields, and skips redundant MESSAGE_SWIPED', async () => {
    const ctx = resetMockStHost();
    const userMsg = { name: 'User', is_user: true, is_system: false, mes: '你好' };
    const source = {
        name: 'Char',
        is_user: false,
        is_system: false,
        mes: '初稿正文A',
        swipes: ['初稿正文A'],
        swipe_id: 0,
        swipe_info: [{ send_date: 't0', extra: {} }],
        extra: {},
        // Simulate Draft A having stale ACU data before swipe rollback
        TavernDB_ACU_IsolatedData: { '': { staleDraftA: true } },
    };
    ctx.chat = [userMsg, source];

    const job = {
        id: 'rewrite-test-1',
        key: `|0|chat-1`,
        index: 1,
        attempt: { index: 1, swipeId: 0, text: '初稿正文A', message: source },
        source,
        original: structuredClone(source),
        prefix: [userMsg],
        automatic: true,
        timing: { startedAt: 100, rewriteStartedAt: 200, finishedAt: 300 },
    };

    await prepareInplace(job, '请认真重写');
    assert.equal(job.targetSwipe, 1);

    // Simulate SillyTavern native swipe.to + shujuku registerNativeSwipeTableCandidate_ACU:
    // 1. New swipe body written at targetSwipe
    source.swipes[1] = '重写后的正文B';
    source.swipe_id = 1;
    source.mes = '重写后的正文B';
    source.swipe_info[1] = { send_date: 't1', extra: {} };
    // 2. shujuku rolled back Draft A's TavernDB_ACU_IsolatedData and attached SwipeArchive
    delete source.TavernDB_ACU_IsolatedData;
    const liveArchive = { '': { version: 2, activeBody: '重写后的正文B', entries: [] } };
    source.TavernDB_ACU_NativeSwipeState = liveArchive;

    let swipedCount = 0;
    let updatedCount = 0;
    ctx.eventSource.on(ctx.eventTypes.MESSAGE_SWIPED, () => { swipedCount += 1; });
    ctx.eventSource.on(ctx.eventTypes.MESSAGE_UPDATED, () => { updatedCount += 1; });

    const outcome = await commitInplace(job, source);

    assert.deepEqual(outcome, { collapsedTail: false });
    assert.strictEqual(source.TavernDB_ACU_NativeSwipeState, liveArchive);
    assert.equal('TavernDB_ACU_IsolatedData' in source, false);
    assert.equal(source.mes, '重写后的正文B');
    assert.equal(source.swipe_id, 1);
    assert.deepEqual(source.swipes, ['初稿正文A', '重写后的正文B']);
    assert.equal(updatedCount, 1);
    assert.equal(swipedCount, 0);
});

test('commitInplace on tool-continuation collapse preserves live ACU fields and emits MESSAGE_DELETED + MESSAGE_SWIPED', async () => {
    const ctx = resetMockStHost();
    const userMsg = { name: 'User', is_user: true, is_system: false, mes: '查询天气并描写' };
    const source = {
        name: 'Char',
        is_user: false,
        is_system: false,
        mes: '初稿正文A',
        swipes: ['初稿正文A'],
        swipe_id: 0,
        swipe_info: [{ send_date: 't0', extra: {} }],
        extra: {},
    };
    ctx.chat = [userMsg, source];

    const job = {
        id: 'rewrite-test-2',
        key: `|0|chat-1`,
        index: 1,
        attempt: { index: 1, swipeId: 0, text: '初稿正文A', message: source },
        source,
        original: structuredClone(source),
        prefix: [userMsg],
        automatic: false,
        timing: { startedAt: 100, rewriteStartedAt: 200, finishedAt: 300 },
    };

    await prepareInplace(job, '请认真重写');
    const liveIsolated = { '': { storageFrame: { version: 2, logEntries: [] } } };
    source.TavernDB_ACU_IsolatedData = liveIsolated;

    const toolMsg = { name: 'System', is_user: false, is_system: true, mes: '', extra: { tool_invocations: [{}] } };
    const finalReply = { name: 'Char', is_user: false, is_system: false, mes: '工具调用后的重写正文B', extra: {} };
    ctx.chat.push(toolMsg, finalReply);

    let deletedArgs = [];
    let swipedCount = 0;
    ctx.eventSource.on(ctx.eventTypes.MESSAGE_DELETED, len => { deletedArgs.push(len); });
    ctx.eventSource.on(ctx.eventTypes.MESSAGE_SWIPED, () => { swipedCount += 1; });

    const outcome = await commitInplace(job, finalReply);

    assert.deepEqual(outcome, { collapsedTail: true });
    assert.equal(ctx.chat.length, 2);
    assert.strictEqual(ctx.chat[1], source);
    assert.strictEqual(source.TavernDB_ACU_IsolatedData, liveIsolated);
    assert.equal(source.mes, '工具调用后的重写正文B');
    assert.deepEqual(deletedArgs, [2]);
    assert.equal(swipedCount, 1);
});

test('fallback collapse preserves live ACU fields on source floor instead of stale original fields', async () => {
    const ctx = resetMockStHost();
    const scopedGuide = { version: 1, sheets: ['sheet_0'] };
    const source = {
        name: 'Char',
        is_user: false,
        is_system: false,
        mes: '初稿正文A',
        swipes: ['初稿正文A'],
        swipe_id: 0,
        swipe_info: [{ send_date: 't0', extra: {} }],
        extra: {},
        TavernDB_ACU_InternalSheetGuide: scopedGuide,
    };
    const feedback = {
        name: 'User',
        is_user: true,
        is_system: false,
        mes: '修改意见',
        extra: { [TEMP]: { id: 'rewrite-fallback-1', sourceIndex: 0 } },
    };
    const result = {
        name: 'Char',
        is_user: false,
        is_system: false,
        mes: '降级重写正文B',
        extra: {},
        // Any ACU write on the temporary tail message must not leak onto final
        TavernDB_ACU_IsolatedData: { '': { tempTail: true } },
    };
    ctx.chat = [source, feedback, result];

    const job = {
        id: 'rewrite-fallback-1',
        key: `|0|chat-1`,
        index: 0,
        attempt: { index: 0, swipeId: 0, text: '初稿正文A', message: source },
        source,
        feedback,
        original: structuredClone(source),
        prefix: [],
        automatic: true,
        timing: { startedAt: 100, rewriteStartedAt: 200, finishedAt: 300 },
    };
    remember(job);

    await collapse(job, result);

    assert.equal(ctx.chat.length, 1);
    assert.strictEqual(ctx.chat[0].TavernDB_ACU_InternalSheetGuide, scopedGuide);
    assert.equal('TavernDB_ACU_IsolatedData' in ctx.chat[0], false);
    assert.equal(ctx.chat[0].mes, '降级重写正文B');
});

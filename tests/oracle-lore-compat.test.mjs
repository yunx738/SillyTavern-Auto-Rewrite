import assert from 'node:assert/strict';
import test from 'node:test';
import { resetMockStHost } from './st-mock.mjs';

globalThis.__USE_STUB_UI__ = true;
resetMockStHost();

const { enable, disable } = await import('../index.js');
const { prepareInplace, commitInplace, recoverInplace } = await import('../inplace-rewrite.js');
const { collapse, remember, TEMP } = await import('../revisions.js');
const { buildOracleLoreFeedback, stripOraclePromptArtifacts } = await import('../oracle-lore-compat.js');

const tick = (ms = 25) => new Promise(resolve => setTimeout(resolve, ms));

function cleanupGlobals() {
    delete globalThis.AutoCardUpdaterAPI;
    delete globalThis.LoreCodexAPI;
    delete globalThis.StoryOracleAPI;
    delete globalThis.StoryOracleOutlineAPI;
    delete globalThis.TavernHelper;
    delete globalThis.TavernHelper_API_ACU;
}

test('AutoRewriteAPI coordinates Draft-A deferral (even for earlier loading_order listeners) and allows Rewrite-B post-reply hooks', async t => {
    t.after(() => { disable(); cleanupGlobals(); });
    disable();
    cleanupGlobals();

    const ctx = resetMockStHost({ name2: '艾琳' });
    ctx.extensionSettings.rewrite_writer = { auto: true, feedback: '请认真重写本段' };
    ctx.chat = [{ name: 'User', is_user: true, is_system: false, mes: '推开星港酒馆的门' }];

    // Simulate Story Oracle / LoreCodex registering MESSAGE_RECEIVED BEFORE Auto-Rewrite (loading_order 50/100 < 220).
    const observedReceiveStates = [];
    ctx.eventSource.on(ctx.eventTypes.MESSAGE_RECEIVED, (id, type) => {
        const api = globalThis.AutoRewriteAPI;
        observedReceiveStates.push({
            id,
            type,
            pending: api?.isPendingForMessage(id) ?? false,
            rewriting: api?.isRewriting(id) ?? false,
            defer: api?.shouldDeferPostReply(id) ?? false,
        });
    });

    const transitions = [];
    ctx._onSwipeTo = async opts => {
        const msg = ctx.chat[opts.forceMesId];
        msg.swipe_id = opts.forceSwipeId;
        await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_SWIPED, opts.forceMesId);
        await ctx.eventSource.emit(ctx.eventTypes.GENERATION_STARTED, 'swipe', {}, false);
        assert.equal(globalThis.AutoRewriteAPI.isRewriting(opts.forceMesId), true);
        assert.deepEqual(globalThis.AutoRewriteAPI.getActiveJob()?.index, opts.forceMesId);
        msg.mes = '重写定稿B';
        msg.swipes[opts.forceSwipeId] = '重写定稿B';
        msg.swipe_info[opts.forceSwipeId] = { send_date: 't1', extra: {} };
        await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_RECEIVED, opts.forceMesId, 'swipe');
        await ctx.eventSource.emit(ctx.eventTypes.GENERATION_ENDED, opts.forceMesId);
    };

    enable();
    assert.equal(globalThis.AutoRewriteAPI?.version, 1);
    assert.equal(globalThis.AutoRewriteAPI.isAutoEnabled(), true);
    const unsub = globalThis.AutoRewriteAPI.subscribe(state => transitions.push(state));

    await ctx.eventSource.emit(ctx.eventTypes.GENERATION_STARTED, 'normal', {}, false);
    const draftMsg = {
        name: '艾琳',
        is_user: false,
        is_system: false,
        mes: '初稿正文A',
        swipes: ['初稿正文A'],
        swipe_id: 0,
        swipe_info: [{ send_date: 't0', extra: {} }],
        extra: {},
    };
    ctx.chat.push(draftMsg);
    await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_RECEIVED, 1, 'normal');
    await ctx.eventSource.emit(ctx.eventTypes.GENERATION_ENDED, 1);

    await tick(80);
    unsub();

    assert.equal(observedReceiveStates.length, 2);
    // 1. Draft A arrival: earlier listener already sees pending=true & defer=true!
    assert.deepEqual(observedReceiveStates[0], {
        id: 1,
        type: 'normal',
        pending: true,
        rewriting: false,
        defer: true,
    });
    // 2. Rewrite B arrival: defer=false so Story Oracle & LoreCodex process the settled rewrite swipe!
    assert.deepEqual(observedReceiveStates[1], {
        id: 1,
        type: 'swipe',
        pending: false,
        rewriting: true,
        defer: false,
    });

    assert.equal(transitions.some(s => s.settled?.index === 1 && s.settled?.inplace === true), true);
    assert.equal(globalThis.AutoRewriteAPI.isRewriting(), false);
    assert.equal(globalThis.AutoRewriteAPI.getActiveJob(), null);

    disable();
    assert.equal(globalThis.AutoRewriteAPI, undefined);
});

test('model-routing isolates Story Oracle Theater/Live CHAT_COMPLETION_SETTINGS_READY requests from secret_id injection', async t => {
    t.after(() => { disable(); cleanupGlobals(); });
    disable();
    cleanupGlobals();

    const ctx = resetMockStHost({
        chatCompletionSettings: {
            chat_completion_source: 'custom',
            custom_url: 'https://main.example/v1',
            custom_model: 'gpt-main',
            custom_include_headers: '',
            custom_include_body: '',
            custom_exclude_body: '',
        },
        extensionSettings: {
            connectionManager: {
                profiles: [{
                    id: 'prof-rewrite',
                    name: 'Rewrite Custom',
                    mode: 'cc',
                    api: 'custom',
                    'api-url': 'https://rewrite.example/v1',
                    model: 'claude-rewrite',
                    'secret-id': 'secret-rewrite-999',
                }],
            },
            rewrite_writer: {
                auto: true,
                feedback: '请精修本段正文',
                profileId: 'prof-rewrite',
                model: 'claude-rewrite',
            },
        },
    });
    // Add custom_model support to settingsToUpdate mock if needed via chatCompletionSettings
    const { settingsToUpdate } = await import('../../../openai.js');
    settingsToUpdate.custom_model = ['#model_custom_select', 'custom_model', '', true];
    const { CONNECT_API_MAP } = await import('../../../slash-commands.js');
    CONNECT_API_MAP.custom = { selected: 'openai', source: 'custom' };

    ctx.chat = [{ name: 'User', is_user: true, is_system: false, mes: '开始行动' }];

    let foreignDirectPayload;
    let foreignTypePayload;
    let ownRewritePayload;

    ctx._onSwipeTo = async opts => {
        const msg = ctx.chat[opts.forceMesId];
        msg.swipe_id = opts.forceSwipeId;
        await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_SWIPED, opts.forceMesId);
        await ctx.eventSource.emit(ctx.eventTypes.GENERATION_STARTED, 'swipe', {}, false);

        // 1. Concurrent Story Oracle Direct-via-Backend call (explicit Authorization header, dropped secret_id)
        foreignDirectPayload = {
            chat_completion_source: 'custom',
            custom_url: 'https://rewrite.example/v1',
            model: 'claude-rewrite',
            custom_include_headers: '{"Authorization":"Bearer sk-oracle-own"}',
        };
        await ctx.eventSource.emit(ctx.eventTypes.CHAT_COMPLETION_SETTINGS_READY, foreignDirectPayload);

        // 2. Concurrent Story Oracle Theater preset call (type: 'normal' while Auto-Rewrite is running root inplace 'swipe')
        foreignTypePayload = {
            type: 'normal',
            chat_completion_source: 'custom',
            custom_url: 'https://rewrite.example/v1',
            model: 'claude-rewrite',
        };
        await ctx.eventSource.emit(ctx.eventTypes.CHAT_COMPLETION_SETTINGS_READY, foreignTypePayload);

        // 3. Auto-Rewrite's own native SillyTavern swipe request
        ownRewritePayload = {
            type: 'swipe',
            chat_completion_source: 'custom',
            custom_url: 'https://rewrite.example/v1',
            model: 'claude-rewrite',
            custom_include_headers: '',
        };
        await ctx.eventSource.emit(ctx.eventTypes.CHAT_COMPLETION_SETTINGS_READY, ownRewritePayload);

        msg.mes = '重写定稿正文';
        msg.swipes[opts.forceSwipeId] = '重写定稿正文';
        msg.swipe_info[opts.forceSwipeId] = { send_date: 't1', extra: {} };
        await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_RECEIVED, opts.forceMesId, 'swipe');
        await ctx.eventSource.emit(ctx.eventTypes.GENERATION_ENDED, opts.forceMesId);
    };

    enable();
    await ctx.eventSource.emit(ctx.eventTypes.GENERATION_STARTED, 'normal', {}, false);
    ctx.chat.push({
        name: 'Char',
        is_user: false,
        is_system: false,
        mes: '初稿A',
        swipes: ['初稿A'],
        swipe_id: 0,
        swipe_info: [{ send_date: 't0', extra: {} }],
        extra: {},
    });
    await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_RECEIVED, 1, 'normal');
    await ctx.eventSource.emit(ctx.eventTypes.GENERATION_ENDED, 1);

    await tick(80);

    assert.equal(foreignDirectPayload.secret_id, undefined, 'Must never overwrite Story Oracle direct Authorization request with secret_id');
    assert.equal(foreignDirectPayload[Symbol.for('st.auto-rewrite.custom-stream')], undefined);
    assert.equal(foreignTypePayload.secret_id, undefined, 'Must never hijack type=normal Theater call during inplace swipe');
    assert.equal(ownRewritePayload.secret_id, 'secret-rewrite-999', 'Own inplace swipe request must receive secret_id');
    assert.equal(ownRewritePayload[Symbol.for('st.auto-rewrite.custom-stream')], true);
});

test('oraclePostReplyBusy (#so-window.so-reply-busy) gates manual rewrite cleanly until Story Oracle finishes', async t => {
    const origGetById = globalThis.document.getElementById;
    t.after(() => {
        globalThis.document.getElementById = origGetById;
        disable();
        cleanupGlobals();
    });
    disable();
    cleanupGlobals();

    let soBusy = true;
    const fakeSoWin = {
        classList: {
            contains: cls => cls === 'so-reply-busy' && soBusy,
        },
    };
    globalThis.document.getElementById = id => (id === 'so-window' ? fakeSoWin : null);

    const ctx = resetMockStHost();
    ctx.extensionSettings.rewrite_writer = { auto: false, feedback: '请手动精修' };
    ctx.chat = [
        { name: 'User', is_user: true, is_system: false, mes: '你好' },
        { name: 'Char', is_user: false, is_system: false, mes: '初稿回复', swipes: ['初稿回复'], swipe_id: 0, swipe_info: [{ extra: {} }], extra: {} },
    ];

    let swipeCalls = 0;
    ctx._onSwipeTo = async opts => {
        swipeCalls += 1;
        const msg = ctx.chat[opts.forceMesId];
        msg.swipe_id = opts.forceSwipeId;
        await ctx.eventSource.emit(ctx.eventTypes.GENERATION_STARTED, 'swipe', {}, false);
        msg.mes = '手动重写完成B';
        msg.swipes[opts.forceSwipeId] = '手动重写完成B';
        msg.swipe_info[opts.forceSwipeId] = { send_date: 't1', extra: {} };
        await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_RECEIVED, opts.forceMesId, 'swipe');
        await ctx.eventSource.emit(ctx.eventTypes.GENERATION_ENDED, opts.forceMesId);
    };

    enable();
    const uiOpts = globalThis.__LAST_REWRITE_UI_OPTS__;
    assert.equal(uiOpts.getView().blocker, '正在完成故事神谕后台处理');
    assert.equal(uiOpts.getView().canRewrite, false);

    // Click manual rewrite while Story Oracle is busy; release .so-reply-busy after 120ms
    const manualPromise = uiOpts.onRewrite(uiOpts.getView().reply);
    setTimeout(() => { soBusy = false; }, 120);
    await manualPromise;
    await tick(80);

    assert.equal(swipeCalls, 1);
    assert.equal(ctx.chat[1].mes, '手动重写完成B');
});

test('per-swipe story_oracle_fix, extra.fate_director, display_text clearing, and so-theater stripping work across inplace, recovery, and fallback collapse', async () => {
    const ctx = resetMockStHost();
    const userMsg = { name: 'User', is_user: true, is_system: false, mes: '查看码头情况' };
    const theaterBlock = '\n\n<!--so-theater:forum:abc_1-->\n```html\n<div>小剧场论坛快照</div>\n```\n<!--/so-theater-->';
    const oracleFixedProse = `校正后的初稿正文${theaterBlock}`;
    const fateBadge = { actionRoll: 82, eventRoll: 41, cardTitle: '雨夜盘查' };

    const source = {
        name: 'Char',
        is_user: false,
        is_system: false,
        mes: oracleFixedProse,
        swipes: ['原始初稿0', oracleFixedProse],
        swipe_id: 1,
        swipe_info: [
            { send_date: 't0', extra: {} },
            // Story Oracle applyFixAsSwipe puts story_oracle_fix ONLY on swipe_info[1].extra!
            { send_date: 't1', extra: { story_oracle_fix: true, custom_oracle_note: 'kept' } },
        ],
        extra: {
            display_text: '<p>旧LWB渲染缓存</p>',
            fate_director: fateBadge,
        },
    };
    ctx.chat = [userMsg, source];

    const job = {
        id: 'rewrite-meta-1',
        key: '|0|chat-1',
        index: 1,
        attempt: { index: 1, swipeId: 1, text: oracleFixedProse, message: source },
        source,
        original: structuredClone(source),
        prefix: [userMsg],
        automatic: false,
        timing: { startedAt: 10, rewriteStartedAt: 20, finishedAt: 30 },
    };

    await prepareInplace(job, '请重写这一段');

    // 1. Theater snapshot HTML is stripped from the draft extension prompt sent to the LLM
    const injectedDraft = ctx.extensionPrompts[`auto_rewrite_${job.id}_draft`]?.value;
    assert.equal(injectedDraft, '校正后的初稿正文');
    assert.equal(injectedDraft.includes('so-theater'), false);

    // 2. Simulate native swipe response
    source.swipe_id = 2;
    source.mes = '全新的重写稿C';
    source.swipes[2] = '全新的重写稿C';
    source.swipe_info[2] = { send_date: 't2', extra: {} };

    await commitInplace(job, source);

    // Original swipe 1 keeps both its full Theater block AND swipe_info[1].extra.story_oracle_fix!
    assert.equal(source.swipes[1], oracleFixedProse);
    assert.equal(source.swipe_info[1].extra.story_oracle_fix, true);
    assert.equal(source.swipe_info[1].extra.custom_oracle_note, 'kept');
    // Newly rewritten swipe 2 must NOT be marked as story_oracle_fix, must drop stale display_text, and must preserve fate_director badge!
    assert.equal(source.swipe_id, 2);
    assert.equal(source.extra.display_text, undefined);
    assert.equal(source.extra.story_oracle_fix, undefined);
    assert.equal(source.swipe_info[2].extra.story_oracle_fix, undefined);
    assert.deepEqual(source.extra.fate_director, fateBadge);

    // 3. Verify crash recovery (recoverInplace) also preserves swipe_info[1].extra.story_oracle_fix without leaking to source.extra
    const crashSource = {
        name: 'Char',
        is_user: false,
        is_system: false,
        mes: '校正稿',
        swipes: ['原稿0', '校正稿'],
        swipe_id: 1,
        swipe_info: [
            { send_date: 't0', extra: {} },
            { send_date: 't1', extra: { story_oracle_fix: true } },
        ],
        extra: {},
    };
    ctx.chat = [userMsg, crashSource];
    const crashJob = {
        id: 'rewrite-crash-1',
        key: '|0|chat-1',
        index: 1,
        attempt: { index: 1, swipeId: 1, text: '校正稿', message: crashSource },
        source: crashSource,
        original: structuredClone(crashSource),
        prefix: [userMsg],
        automatic: true,
        timing: { startedAt: 1, rewriteStartedAt: 2 },
    };
    await prepareInplace(crashJob, '重写');
    const recovered = await recoverInplace();
    assert.equal(recovered, true);
    assert.equal(crashSource.swipe_info[1].extra.story_oracle_fix, true);
    assert.equal(crashSource.extra.story_oracle_fix, undefined);

    // 4. Verify fallback collapse() preserves swipe_info[sourceSwipe].extra.story_oracle_fix, fate_director, and clears display_text
    const fbSource = {
        name: 'Char',
        is_user: false,
        is_system: false,
        mes: '初稿校正版',
        swipes: ['初稿校正版'],
        swipe_id: 0,
        swipe_info: [{ send_date: 't0', extra: { story_oracle_fix: true } }],
        extra: { display_text: '旧渲染缓存', fate_director: fateBadge },
    };
    const fbFeedback = {
        name: 'User',
        is_user: true,
        is_system: false,
        mes: '修改意见',
        extra: { [TEMP]: { id: 'rewrite-fb-meta', sourceIndex: 0 } },
    };
    const fbResult = {
        name: 'Char',
        is_user: false,
        is_system: false,
        mes: '降级重写稿B',
        extra: { display_text: '临时渲染缓存' },
    };
    ctx.chat = [fbSource, fbFeedback, fbResult];
    const fbJob = {
        id: 'rewrite-fb-meta',
        key: '|0|chat-1',
        index: 0,
        attempt: { index: 0, swipeId: 0, text: '初稿校正版', message: fbSource },
        source: fbSource,
        feedback: fbFeedback,
        original: structuredClone(fbSource),
        prefix: [],
        automatic: true,
        timing: { startedAt: 1, rewriteStartedAt: 2, finishedAt: 3 },
    };
    remember(fbJob);
    await collapse(fbJob, fbResult);

    assert.equal(ctx.chat.length, 1);
    assert.equal(ctx.chat[0].swipe_info[0].extra.story_oracle_fix, true);
    assert.equal(ctx.chat[0].swipe_info[1].extra.story_oracle_fix, undefined);
    assert.equal(ctx.chat[0].extra.display_text, undefined);
    assert.deepEqual(ctx.chat[0].extra.fate_director, fateBadge);
});

test('Fate-Director compatibility locks dice/arc on inplace swipe and snapshots/restores turn counters on fallback rewrite', async t => {
    t.after(() => { disable(); cleanupGlobals(); });
    disable();
    cleanupGlobals();

    // Part A: Inplace CC mode locks swipePolicy='lock' & arcRerollOnSwipe=false during swipe.to without saving settings
    const ctx = resetMockStHost();
    ctx.extensionSettings.fate_director = {
        enabled: true,
        swipePolicy: 'reroll',
        arcRerollOnSwipe: true,
    };
    ctx.extensionSettings.rewrite_writer = { auto: true, feedback: '请重写正文' };
    ctx.chat = [{ name: 'User', is_user: true, is_system: false, mes: '潜入仓库' }];

    let observedFdDuringSwipe = null;
    let settingsSavesBeforeSwipe = 0;
    ctx._onSwipeTo = async opts => {
        observedFdDuringSwipe = { ...ctx.extensionSettings.fate_director };
        settingsSavesBeforeSwipe = ctx.saveSettingsCalls;
        const msg = ctx.chat[opts.forceMesId];
        msg.swipe_id = opts.forceSwipeId;
        await ctx.eventSource.emit(ctx.eventTypes.GENERATION_STARTED, 'swipe', {}, false);
        msg.mes = '重写潜入正文B';
        msg.swipes[opts.forceSwipeId] = '重写潜入正文B';
        msg.swipe_info[opts.forceSwipeId] = { send_date: 't1', extra: {} };
        await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_RECEIVED, opts.forceMesId, 'swipe');
        await ctx.eventSource.emit(ctx.eventTypes.GENERATION_ENDED, opts.forceMesId);
    };

    enable();
    await ctx.eventSource.emit(ctx.eventTypes.GENERATION_STARTED, 'normal', {}, false);
    ctx.chat.push({
        name: 'Char',
        is_user: false,
        is_system: false,
        mes: '初稿潜入A',
        swipes: ['初稿潜入A'],
        swipe_id: 0,
        swipe_info: [{ send_date: 't0', extra: {} }],
        extra: { fate_director: { actionRoll: 91 } },
    });
    await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_RECEIVED, 1, 'normal');
    await ctx.eventSource.emit(ctx.eventTypes.GENERATION_ENDED, 1);
    await tick(80);

    assert.deepEqual(observedFdDuringSwipe, {
        enabled: true,
        swipePolicy: 'lock',
        arcRerollOnSwipe: false,
    });
    assert.deepEqual(ctx.extensionSettings.fate_director, {
        enabled: true,
        swipePolicy: 'reroll',
        arcRerollOnSwipe: true,
    });
    assert.equal(ctx.saveSettingsCalls, settingsSavesBeforeSwipe, 'In-memory Fate-Director lock must not trigger settings save churn');
    assert.deepEqual(ctx.chat[1].extra.fate_director, { actionRoll: 91 });
    disable();

    // Part B: Non-CC fallback mode snapshots chatMetadata.fate_director, sets skipNextTurn + activeArc.paused, forwards cue, and restores
    const fbCtx = resetMockStHost({ mainApi: 'textgenerationwebui' });
    fbCtx.chatMetadata.fate_director = {
        skipNextTurn: false,
        snoozeTurns: 2,
        emptyStreak: 1,
        activeForeshadowing: { id: 'f1', turnsLeft: 3 },
        activeArc: { id: 'arc1', paused: false, turnsInBeat: 2 },
        lastTurnReport: { composedPrompt: '【玩家行动裁决】1d100=88 大成功' },
    };
    fbCtx.extensionSettings.rewrite_writer = { auto: true, feedback: '请重写正文' };
    fbCtx.chat = [{ name: 'User', is_user: true, is_system: false, mes: '撬开铁锁' }];

    let observedMetaDuringFallback = null;
    let feedbackMesDuringFallback = '';
    fbCtx._onGenerate = async () => {
        observedMetaDuringFallback = structuredClone(fbCtx.chatMetadata.fate_director);
        feedbackMesDuringFallback = fbCtx.chat.at(-1)?.mes || '';
        // Simulate Fate-Director's commit mutating chatMetadata during normal generate
        fbCtx.chatMetadata.fate_director.skipNextTurn = false;
        fbCtx.chatMetadata.fate_director.snoozeTurns = 1;
        fbCtx.chatMetadata.fate_director.activeArc.turnsInBeat = 99;
        await fbCtx.eventSource.emit(fbCtx.eventTypes.GENERATION_STARTED, 'normal', { automatic_trigger: true }, false);
        fbCtx.chat.push({
            name: 'Char',
            is_user: false,
            is_system: false,
            mes: '降级重写开锁正文B',
            extra: {},
        });
        await fbCtx.eventSource.emit(fbCtx.eventTypes.MESSAGE_RECEIVED, fbCtx.chat.length - 1, 'normal');
        await fbCtx.eventSource.emit(fbCtx.eventTypes.GENERATION_ENDED, fbCtx.chat.length - 1);
    };

    enable();
    await fbCtx.eventSource.emit(fbCtx.eventTypes.GENERATION_STARTED, 'normal', {}, false);
    fbCtx.chat.push({
        name: 'Char',
        is_user: false,
        is_system: false,
        mes: '初稿开锁A',
        swipes: ['初稿开锁A'],
        swipe_id: 0,
        swipe_info: [{ send_date: 't0', extra: {} }],
        extra: { fate_director: { actionRoll: 88 } },
    });
    await fbCtx.eventSource.emit(fbCtx.eventTypes.MESSAGE_RECEIVED, 1, 'normal');
    await fbCtx.eventSource.emit(fbCtx.eventTypes.GENERATION_ENDED, 1);
    await tick(80);

    assert.equal(observedMetaDuringFallback.skipNextTurn, true);
    assert.equal(observedMetaDuringFallback.activeArc.paused, true);
    assert.equal(feedbackMesDuringFallback.includes('1d100=88 大成功'), true);
    // Exact post-Draft-A snapshot restored without double-counting!
    assert.equal(fbCtx.chatMetadata.fate_director.skipNextTurn, false);
    assert.equal(fbCtx.chatMetadata.fate_director.snoozeTurns, 2);
    assert.equal(fbCtx.chatMetadata.fate_director.activeArc.paused, false);
    assert.equal(fbCtx.chatMetadata.fate_director.activeArc.turnsInBeat, 2);
    assert.deepEqual(fbCtx.chat[1].extra.fate_director, { actionRoll: 88 });
});

test('buildOracleLoreFeedback composes LoreCodex temporal gate, author style, Story Oracle outline/guidance, seqPulse, and TavernHelper fallback', async t => {
    t.after(() => cleanupGlobals());
    cleanupGlobals();

    const ctx = resetMockStHost({ name2: '芙拉米尔' });

    // 1. Zero footprint in plain vanilla chats
    const empty = await buildOracleLoreFeedback(ctx, { draftText: '普通正文', feedbackText: '请重写' });
    assert.equal(empty, '');

    // 2. Full structured LoreCodexAPI.getRewriteContext + StoryOracleAPI.guidance + seqPulse
    globalThis.LoreCodexAPI = {
        getRewriteContext: () => ({
            schemaVersion: 1,
            enabled: true,
            chatId: 'chat-1',
            corpusId: 'ash-starport',
            corpusName: '灰烬星港编年史',
            temporalGate: {
                maxOrder: 4,
                orderLabel: '章节序',
                unlockedStageSummary: '主角团刚抵达下层黑市，尚未接触议会内鬼。',
                lookaheadAnchors: [
                    { order: 5, title: '第五章·钟楼密约', preconditionHint: '可提及远处钟楼停摆与巡逻加密' },
                    { order: 6, title: '第六章·议会叛变', preconditionHint: '严禁提前揭晓副官身份' },
                ],
                futureInvariants: [
                    '副官雷恩在第六章前必须保持盟友表象且存活',
                    '黑市通行密钥尚未损毁',
                ],
            },
            authorStyle: {
                source: 'explicit',
                workTitle: '灰烬星港编年史',
                authorName: '林雾',
                outlineMandateText: '冷硬派太空歌剧大纲规范',
                proseDigestText: '冷硬派太空歌剧笔触：短句快切与潮湿金属器物细节交织，对话克制带行业黑话，占35%~45%，忌现代琐碎家常流水账。',
            },
            activePlotGuide: {
                bookName: '芙拉米尔-剧情指导',
                comment: '剧情指导2',
                tagName: 'plot_outline',
                content: `<plot_outline>
## 📍 当前章节
章节名: 黑市换证
时间跨度: 今夜21:00 - 23:30
核心区域: 下层锈铁街
## 🎯 必须触发事件（MUST）
| M1 | 进入茶馆 | 与老铁匠核对旧徽章暗语 | 无 | 成功 |
## 📌 建议触发事件（SHOULD）
• 察觉街口巡逻无人机异动
## 🔒 GM专用（禁止在主视角叙事中透露）
> 副官雷恩正通过加密频段监控锈铁街，但主角团毫不知情。
</plot_outline>`,
            },
        }),
    };
    globalThis.StoryOracleAPI = {
        guidance: {
            getActive: () => ({
                schemaVersion: 1,
                chatId: 'chat-1',
                revision: 2,
                kind: 'seq',
                directive: '第2拍：在茶馆暗语交接中试探老铁匠口风，不急于亮出底牌',
                intensity: '推进',
            }),
        },
    };
    ctx.extensionPrompts.storyOracle_seqPulse = { value: '落拍协议已启用' };

    const composed = await buildOracleLoreFeedback(ctx, {
        draftText: '初稿内容\n<so_seq>拍=2 码=K7Q9 状态=进行中</so_seq>',
        feedbackText: '先用<pre>...</pre>分析',
    });

    assert.match(composed, /【剧情阶段、人物设定与原作者文风参考（重写时请一并遵守）】/);
    assert.match(composed, /剧情指导2/);
    assert.match(composed, /与老铁匠核对旧徽章暗语/);
    assert.match(composed, /幕后背景与信息差/);
    assert.match(composed, /保护玩家角色设定与自主权/);
    assert.match(composed, /第2拍：在茶馆暗语交接中试探老铁匠口风/);
    assert.match(composed, /章节序 <= 4/);
    assert.match(composed, /第五章·钟楼密约/);
    assert.match(composed, /副官雷恩在第六章前必须保持盟友表象且存活/);
    assert.match(composed, /《灰烬星港编年史》（原作者：林雾）/);
    assert.match(composed, /冷硬派太空歌剧笔触/);
    assert.match(composed, /在 pre 标签内部不要出现任何尖括号 < 或 >/);
    assert.match(composed, /<so_seq>拍=… 码=… 状态=…<\/so_seq>/);
    assert.match(composed, /避免出现网络黑话、圈层术语或评论腔套话/);

    // 3. Fallback when LoreCodexAPI is absent: reads ALL enabled multi-tier outlines (<arc_outline>, <volume_outline>, Sandbox <plot_outline>)
    cleanupGlobals();
    ctx.extensionPrompts = {
        story_oracle_plan: { value: '保持悬疑压迫感，不要提前和盘托出' },
    };
    globalThis.TavernHelper = {
        async getLorebookEntries(bookName) {
            assert.equal(bookName, '芙拉米尔-剧情指导');
            return [
                { uid: 1, comment: '剧情指导', enabled: false, content: '<plot_outline>已停用旧章</plot_outline>' },
                {
                    uid: 2,
                    comment: '剧情指导2',
                    enabled: true,
                    content: `<arc_outline>
## 👑 第1篇：星港权柄篇
涵盖范围: 卷1 - 卷5
## 📖 五卷战略规划 (VOLUME ROADMAP)
• 【卷一】(潜入与蛰伏): 熟悉灰烬港规则，获取初始筹码。
## ⚠️ 写作注意事项 (剧情保障底线)
• 保持人物判断力: 高层角色必须保持城府与分寸。
• 保持阵营信息差: 卷五前各方势力维持各自立场与秘密。
</arc_outline>`,
                },
                {
                    uid: 3,
                    comment: '剧情指导3',
                    enabled: true,
                    content: `<volume_outline>
## 📚 第1卷：锈铁暗流
定位: 约10章 (当前位于：第2章)
## 📊 人物状态与关系进展 (HEROINE METRICS)
• 核心人物: 芙拉米尔（保持审慎戒备，不要过快顺从）
## 🗺️ 十章推进安排 (NARRATIVE BEATS)
◆ 阶段一：日常伪装与破绽 (约第1-2章) - 维持表面委托关系
## 🔒 秘密与物品栏 (SECRETS & INVENTORY)
• 关键道具: 加密星图芯片
• 信息差: 芙拉米尔尚不知晓议会密令真伪
</volume_outline>`,
                },
                {
                    uid: 4,
                    comment: '剧情指导4',
                    enabled: true,
                    content: `<plot_outline>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
## 📍 世界状态快照（WORLD STATE SNAPSHOT）
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
章节名: 雨夜追踪
时间窗口: 第1夜 21:00 — 24:00
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
## 🌊 世界自转推进表（WORLD CLOCK TABLE）
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
| T1 | 21:30 | 东门巡卫换岗封锁 | 世界自动 | 老铁匠锁门烧毁账册 | 巷口火光与烟味 |
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
## 第一部分：章节完结条件
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
条件A: T5发生
最低推进要求:
  □ 世界时间至少推进到第1夜23:00之后
  □ 至少2个NPC自主推进节点已触发
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
## 🕳️ 暗线：暗中发生的事件（UNDERCURRENT EVENT CHAIN）
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
| U1 | 21:45 | 审判庭密探潜入钟楼（GM专用） | 屋檐滴水声骤停一瞬 |
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
## 🔒 GM 知识库（FORBIDDEN LAYER — 禁止泄露给玩家视角）
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
世界底层真相:
> 东门封锁实为议会副官借刀杀人，玩家与芙拉米尔此刻绝不知情。
</plot_outline>`,
                },
            ];
        },
    };

    const fallbackComposed = await buildOracleLoreFeedback(ctx, { draftText: '初稿', feedbackText: '重写' });
    // Verify all 3 active tiers (<arc_outline>, <volume_outline>, Sandbox <plot_outline>) are preserved simultaneously!
    assert.equal(fallbackComposed.includes('已停用旧章'), false);
    assert.match(fallbackComposed, /<arc_outline>/);
    assert.match(fallbackComposed, /星港权柄篇/);
    assert.match(fallbackComposed, /保持阵营信息差/);
    assert.match(fallbackComposed, /<volume_outline>/);
    assert.match(fallbackComposed, /芙拉米尔（保持审慎戒备/);
    assert.match(fallbackComposed, /阶段一：日常伪装与破绽/);
    assert.match(fallbackComposed, /加密星图芯片/);
    assert.match(fallbackComposed, /<plot_outline>/);
    assert.match(fallbackComposed, /雨夜追踪/);
    assert.match(fallbackComposed, /东门巡卫换岗封锁/);
    assert.match(fallbackComposed, /最低推进要求/);
    assert.match(fallbackComposed, /世界时间至少推进到第1夜23:00之后/);
    assert.match(fallbackComposed, /审判庭密探潜入钟楼/);
    assert.match(fallbackComposed, /议会副官借刀杀人/);
    assert.match(fallbackComposed, /保持悬疑压迫感，不要提前和盘托出/);
    assert.match(fallbackComposed, /能力失控、力量反噬/);

    // 4. Oregairu (《春物》) style-and-plot unity: protects 1st-person inner thoughts, reading social atmosphere, and unspoken subtext against generic minimalist rules
    ctx.extensionPrompts = {};
    delete globalThis.TavernHelper;
    globalThis.LoreCodexAPI = {
        getRewriteContext: () => ({
            schemaVersion: 1,
            enabled: true,
            chatId: 'chat-oregairu',
            corpusId: 'oregairu',
            corpusName: '我的青春恋爱物语果然有问题',
            temporalGate: {
                maxOrder: 7,
                orderLabel: '卷序',
                unlockedStageSummary: '侍奉部京都修学旅行前夕，表面维持日常委托，实则三人都在回避关系裂痕。',
                lookaheadAnchors: [
                    { order: 8, title: '第八卷·学生会选举', preconditionHint: '保持看破不说破的脆弱平衡，不要提前挑明矛盾哭诉' },
                ],
                futureInvariants: ['侍奉部尚未公开决裂，核心诉求尚未在三人面前直接挑明'],
            },
            authorStyle: {
                source: 'derived',
                workTitle: '我的青春恋爱物语果然有问题',
                authorName: '渡航',
                outlineMandateText: '以日常小事与言外之意推进人物关系',
                proseDigestText: '第一人称细腻自嘲的内心活动与轻快冷幽默对话穿插，日常小事（罐装咖啡、泡茶时的停顿、群聊已读）承载人物关系张力。',
                stylePlotCouplingText: '第一人称迂回的内心活动本身就是推进情节的主要方式；事件规模以活动室日常小事与现场气氛变化为主；人物习惯察言观色、借玩笑掩饰真心，在转折点到来前不要把未说破的心思直接挑明。',
            },
            activePlotGuide: null,
        }),
    };

    const oregairuComposed = await buildOracleLoreFeedback(ctx, {
        draftText: '初稿',
        feedbackText: '不要强行思考，不要为普通的停顿赋予深层含义',
    });
    assert.match(oregairuComposed, /《我的青春恋爱物语果然有问题》（原作者：渡航）/);
    assert.match(oregairuComposed, /以原作者写作风格为准/);
    assert.match(oregairuComposed, /第一人称迂回的内心活动本身就是推进情节的主要方式/);
    assert.match(oregairuComposed, /察言观色/);
    assert.match(oregairuComposed, /看破不说破/);
    assert.match(oregairuComposed, /不要把未说破的心思强行改写成直接挑明/);
    assert.match(oregairuComposed, /不要把人物标志性的内心活动删成干瘪的直白叙述/);

    // Strict zero-jargon assertion on generated prompt
    for (const banned of ['OOC', '同构', '耦合', '门控', '叙事语法', 'Zone A', 'Zone B', '剥洋葱', '压舱石', '织招', '读空气', '直球', '狗血', '降智', '倒贴', '白给', '抢跑']) {
        assert.equal(oregairuComposed.includes(banned), false, `Prompt must not contain jargon: ${banned}`);
    }
});

test('bundledFeedbackVersion=3 adds selectable plain-Chinese 5-step preset without overwriting user feedback entries or using jargon', async t => {
    t.after(() => { disable(); cleanupGlobals(); });
    disable();
    cleanupGlobals();

    const ctx = resetMockStHost();
    const customEntry = {
        id: 'user-custom-1',
        name: '我的专属古风文风意见',
        content: '保持古龙式短句留白。',
        enabled: true,
        order: 1,
        always: true,
        match: 'any',
        presets: [],
        characters: [],
    };
    ctx.extensionSettings.rewrite_writer = {
        auto: false,
        feedback: '保持古龙式短句留白。',
        feedbackLibraryVersion: 1,
        bundledFeedbackVersion: 2,
        feedbackEntries: [structuredClone(customEntry)],
    };

    enable();
    const store = ctx.extensionSettings.rewrite_writer;
    assert.equal(store.bundledFeedbackVersion, 3);
    assert.equal(store.feedbackEntries[0].id, 'user-custom-1');
    assert.equal(store.feedbackEntries[0].content, '保持古龙式短句留白。');
    assert.equal(store.feedbackEntries[0].enabled, true);

    const added = store.feedbackEntries.find(e => e.name === '贴合原作剧情与人物五步修改意见');
    assert.ok(added, 'New bundled 5-step preset must be registered');
    assert.equal(added.enabled, false, 'New bundled preset must default to disabled so existing user setups never change unexpectedly');
    assert.match(added.content, /<pre>\.\.\.<\/pre>/);
    assert.match(added.content, /不要出现任何尖括号/);
    assert.match(added.content, /原作后期才会出现的重要情节/);
    assert.match(added.content, /多视角/);
    assert.match(added.content, /避免出现网络黑话、圈层术语或评论腔套话/);
    for (const banned of ['OOC', '同构', '耦合', '门控', '叙事语法', 'Zone A', 'Zone B', '剥洋葱', '压舱石', '织招', '读空气', '直球', '狗血', '降智', '倒贴', '白给', '抢跑', '工具人', '名场面']) {
        assert.equal(added.content.includes(banned), false, `Bundled preset must not contain jargon: ${banned}`);
        assert.equal(added.name.includes(banned), false, `Bundled preset title must not contain jargon: ${banned}`);
    }

    assert.equal(stripOraclePromptArtifacts('正文段落\n\n<!--so-theater:chat:1-->\n```html\n<b>x</b>\n```\n<!--/so-theater-->'), '正文段落');
});

test('buildOracleLoreFeedback reads active outlines directly from StoryOracleOutlineAPI when LoreCodexAPI is absent', async t => {
    t.after(() => cleanupGlobals());
    cleanupGlobals();

    const ctx = resetMockStHost({ name2: '雪之下雪乃' });
    globalThis.StoryOracleOutlineAPI = {
        version: 1,
        getActivePlotGuides: () => [
            {
                bookName: '雪之下雪乃-剧情指导',
                comment: '剧情指导3',
                tagName: 'plot_outline',
                content: `<plot_outline>
## 📍 当前章节
章节名: 放学后的侍奉部委托
## 🎯 必须触发事件（MUST）
| M1 | 讨论文化祭预算 | 在茶香与沉默中互相试探真实想法 | 无 | 成功 |
</plot_outline>`,
            },
        ],
    };

    const composed = await buildOracleLoreFeedback(ctx, { draftText: '初稿', feedbackText: '请重写' });
    assert.match(composed, /剧情指导3/);
    assert.match(composed, /放学后的侍奉部委托/);
    assert.match(composed, /在茶香与沉默中互相试探真实想法/);
});

test('buildOracleLoreFeedback ignores canon timeline/style/progress when this card switched 检索原作 off, but still follows active outlines', async t => {
    t.after(() => cleanupGlobals());
    cleanupGlobals();

    const ctx = resetMockStHost({ name2: '原创角色' });
    ctx.extensionPrompts.lorecodex_context = { value: '《某名作》进度序<=9 防剧透' };
    globalThis.LoreCodexAPI = {
        getRewriteContext: () => ({
            schemaVersion: 1,
            enabled: true,
            corpusName: '某名作',
            temporalGate: { maxOrder: 9, orderLabel: '章节序', futureInvariants: ['名作里的某人在第十章前必须存活'] },
            authorStyle: { workTitle: '某名作', authorName: '某作者', proseDigestText: '名作文风摘要' },
        }),
        getLastRetrieval: () => ({ skip: false, snapshot: { corpus_name: '某名作', max_order: 9, guide: '名作阶段摘要' } }),
    };
    globalThis.StoryOracleOutlineAPI = {
        version: 1,
        getLoreModes: () => ({ enableCanonLookup: false, enableInspirationLookup: true, inspirationCorpusIds: ['b1'] }),
        getActivePlotGuides: () => [{
            comment: '剧情指导2',
            tagName: 'plot_outline',
            content: '<plot_outline>\n## 📍 当前章节\n章节名: 原创章节\n## 🎯 必须触发事件（MUST）\n| M1 | 清晨出门 | 在门口遇到邻居 | 无 | 成功 |\n</plot_outline>',
        }],
    };

    const off = await buildOracleLoreFeedback(ctx, { draftText: '初稿', feedbackText: '请重写' });
    assert.match(off, /原创章节/);
    assert.match(off, /在门口遇到邻居/);
    for (const leaked of ['某名作', '名作文风摘要', '某作者', '名作里的某人', '名作阶段摘要', '章节序 <= 9']) {
        assert.equal(off.includes(leaked), false, `canon-off card must not receive: ${leaked}`);
    }

    // Switch canon back on: the same sources are used again
    globalThis.StoryOracleOutlineAPI.getLoreModes = () => ({ enableCanonLookup: true, enableInspirationLookup: false, inspirationCorpusIds: [] });
    const on = await buildOracleLoreFeedback(ctx, { draftText: '初稿', feedbackText: '请重写' });
    assert.match(on, /某名作/);
    assert.match(on, /名作里的某人在第十章前必须存活/);
});

test('buildOracleLoreFeedback fallback resolves safe-named (《》-stripped) plot guide books and falls back to ctx.loadWorldInfo when Helper throws', async t => {
    t.after(() => cleanupGlobals());
    cleanupGlobals();

    const charName = '《樱花庄》  沙盒:4.0';
    const safeBookName = '樱花庄 沙盒4.0-剧情指导';
    const ctx = resetMockStHost({ name2: charName });
    ctx.loadWorldInfo = async name => {
        if (name !== safeBookName) return null;
        return {
            entries: {
                1: {
                    uid: 1,
                    comment: '剧情指导2',
                    disable: false,
                    content: '<plot_outline>\n## 📍 当前章节\n章节名: 安全书名回读测试\n## 🎯 必须触发事件（MUST）\n| M1 | 午后茶会 | 核对安全书名回退 | 无 | 成功 |\n</plot_outline>',
                },
            },
        };
    };
    globalThis.TavernHelper = {
        getWorldbookNames: () => ['其他世界书', safeBookName],
        getLorebookEntries: async name => {
            throw new Error(`未能找到世界书 '${name}'`);
        },
    };

    const composed = await buildOracleLoreFeedback(ctx, { draftText: '初稿', feedbackText: '请重写' });
    assert.match(composed, /安全书名回读测试/);
    assert.match(composed, /核对安全书名回退/);
});

test('buildOracleLoreFeedback extracts 中间可发生的情节与过渡推进 and instructs relaxed low-density pacing', async t => {
    t.after(() => cleanupGlobals());
    cleanupGlobals();

    const ctx = resetMockStHost({ name2: '雪之下雪乃' });
    globalThis.StoryOracleOutlineAPI = {
        version: 1,
        getActivePlotGuides: () => [
            {
                bookName: '雪之下雪乃-剧情指导',
                comment: '剧情指导2',
                tagName: 'plot_outline',
                content: `<plot_outline>
## 📍 当前章节
章节名: 过渡章节
## 🌱 中间可发生的情节与过渡推进
• 过渡情节1: 按原作风格自由推进的衔接场景与互动空间
</plot_outline>`,
            },
        ],
    };

    const composed = await buildOracleLoreFeedback(ctx, { draftText: '初稿', feedbackText: '请重写' });
    assert.match(composed, /中间可发生的情节与过渡推进/);
    assert.match(composed, /按原作风格自由推进的衔接场景与互动空间/);
    assert.match(composed, /舒缓、低密度的推进节奏/);
    assert.match(composed, /自然展开本阶段安排的中间情节与互动空间/);
    assert.match(composed, /不要匆忙跨时间跳过中间情节/);
});
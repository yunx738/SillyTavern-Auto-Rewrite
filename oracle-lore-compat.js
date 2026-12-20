// Compatibility & plot/style alignment layer for:
// - 故事神谕 (namelessone88/story-oracle) + 故事神谕·大纲版 (JulyXP3/story-oracle-outline)
// - LoreCodex (st-tree-lore / LoreCodexAPI)
// - Fate & Weave (hhergg1/Fate-Director)

const AUTO_REWRITE_API_SYMBOL = Symbol.for('st.auto-rewrite.api.v1');
const THEATER_SNAPSHOT_STRIP_RE = /\n*<!--so-theater:[\s\S]*?<!--\/so-theater-->/g;
const SEQ_PULSE_TAG_RE = /<so_seq\b[^>\r\n]*>[^<\r\n]*<\/so_seq>/i;
const PLOT_GUIDE_COMMENT_RE = /^剧情指导(?:\d+)?$/;
const TRANSIENT_EXTRA_KEYS = new Set([
    'auto_rewrite_inplace',
    'auto_rewrite_mvu',
    'auto_rewrite_temporary',
]);
const PLOT_GUIDE_TIMEOUT_MS = 1200;

function clone(value) {
    return structuredClone(value);
}

function getWindowCandidates() {
    const out = [globalThis];
    for (const key of ['window', 'parent', 'top']) {
        try {
            const win = globalThis[key];
            if (win && typeof win === 'object' && !out.includes(win)) out.push(win);
        } catch {
            // Cross-origin frame access is safely ignored.
        }
    }
    return out;
}

export function getLoreCodexApi() {
    for (const win of getWindowCandidates()) {
        try {
            if (win.LoreCodexAPI && typeof win.LoreCodexAPI === 'object') return win.LoreCodexAPI;
        } catch { /* ignore */ }
    }
    return null;
}

export function getStoryOracleApi() {
    for (const win of getWindowCandidates()) {
        try {
            if (win.StoryOracleAPI && typeof win.StoryOracleAPI === 'object') return win.StoryOracleAPI;
        } catch { /* ignore */ }
    }
    return null;
}

export function getStoryOracleOutlineApi() {
    for (const win of getWindowCandidates()) {
        try {
            if (win.StoryOracleOutlineAPI && typeof win.StoryOracleOutlineAPI === 'object') return win.StoryOracleOutlineAPI;
        } catch { /* ignore */ }
    }
    return null;
}

function getTavernHelper() {
    for (const win of getWindowCandidates()) {
        try {
            if (win.TavernHelper && typeof win.TavernHelper.getLorebookEntries === 'function') {
                return win.TavernHelper;
            }
            if (win.TavernHelper_API_ACU && typeof win.TavernHelper_API_ACU.getLorebookEntries === 'function') {
                return win.TavernHelper_API_ACU;
            }
        } catch { /* ignore */ }
    }
    return null;
}

/**
 * Pure DOM detection of Story Oracle's reply/post-reply busy lock (.so-reply-busy).
 * Story Oracle toggles this class synchronously via soSyncReplyBusy() whenever
 * isGenerating, postReplyBusy (autoFix/autoDiagnose/autoScenes/weiyu/board), or liveSummary is active.
 */
export function oraclePostReplyBusy() {
    try {
        const win = globalThis.document?.getElementById?.('so-window');
        return Boolean(win?.classList?.contains?.('so-reply-busy'));
    } catch {
        return false;
    }
}

/**
 * Observe #so-window class mutations so rewrite UI / queue refreshes promptly
 * when Story Oracle's .so-reply-busy lock clears.
 */
export function subscribeOracleActivity(onChange) {
    let disposed = false;
    let observedNode = null;
    let classObserver = null;
    let rootObserver = null;
    let lastBusy = oraclePostReplyBusy();

    const check = () => {
        if (disposed) return;
        const nextBusy = oraclePostReplyBusy();
        if (nextBusy !== lastBusy) {
            lastBusy = nextBusy;
            onChange?.();
        }
    };

    const bindWindow = () => {
        if (disposed || typeof MutationObserver !== 'function') return;
        const node = globalThis.document?.getElementById?.('so-window') ?? null;
        if (node === observedNode) return;
        classObserver?.disconnect();
        classObserver = null;
        observedNode = node;
        if (node && typeof node.nodeType === 'number') {
            classObserver = new MutationObserver(check);
            try {
                classObserver.observe(node, { attributes: true, attributeFilter: ['class'] });
            } catch {
                classObserver = null;
            }
        }
        check();
    };

    bindWindow();
    if (!observedNode && typeof MutationObserver === 'function' && globalThis.document?.body?.nodeType === 1) {
        try {
            rootObserver = new MutationObserver(() => {
                bindWindow();
                if (observedNode && rootObserver) {
                    rootObserver.disconnect();
                    rootObserver = null;
                }
            });
            rootObserver.observe(globalThis.document.body, { childList: true });
        } catch {
            rootObserver = null;
        }
    }

    const dispose = () => {
        disposed = true;
        classObserver?.disconnect();
        classObserver = null;
        rootObserver?.disconnect();
        rootObserver = null;
        observedNode = null;
    };
    dispose.rebind = bindWindow;
    return dispose;
}

/**
 * Install globalThis.AutoRewriteAPI (v1) so LoreCodex's Story Oracle bridge and
 * Full-Auto Outline Takeover coordinate cleanly without racing Draft A vs Rewrite B.
 */
export function installAutoRewriteApi(getState) {
    const listeners = new Set();
    let lastSignature = '';

    const readState = () => {
        const raw = getState?.() ?? {};
        const auto = Boolean(raw.installed && raw.auto);
        const runningJob = raw.installed && raw.running && !raw.running.cancelled ? raw.running : null;
        const pendingIndex = raw.installed && Number.isInteger(raw.pendingIndex) ? raw.pendingIndex : null;
        const imminentIndex = raw.installed && !runningJob && pendingIndex === null && auto && Number.isInteger(raw.imminentAutoIndex)
            ? raw.imminentAutoIndex
            : null;
        const effectivePendingIndex = pendingIndex ?? imminentIndex;
        const runningIndex = runningJob && Number.isInteger(runningJob.index) ? runningJob.index : null;
        return {
            installed: Boolean(raw.installed),
            auto,
            pending: effectivePendingIndex !== null,
            pendingIndex: effectivePendingIndex,
            running: Boolean(runningJob),
            runningJob,
            index: runningIndex ?? effectivePendingIndex,
        };
    };

    const emit = (extra = null) => {
        const cur = readState();
        const sig = `${cur.auto}|${cur.pending}|${cur.pendingIndex ?? ''}|${cur.running}|${cur.runningJob?.id ?? ''}|${cur.runningJob?.generating ? 1 : 0}|${extra?.settled?.id ?? ''}`;
        if (!extra && sig === lastSignature) return;
        lastSignature = sig;
        const payload = {
            pending: cur.pending,
            running: cur.running,
            index: cur.index,
            ...(extra?.settled ? { settled: { ...extra.settled } } : {}),
        };
        for (const listener of [...listeners]) {
            try {
                listener(payload);
            } catch (error) {
                console.warn('[Auto Rewrite] AutoRewriteAPI subscriber failed', error);
            }
        }
    };

    const api = {
        version: 1,
        isAutoEnabled() {
            return readState().auto;
        },
        isPendingForMessage(messageIndex) {
            const cur = readState();
            if (!cur.pending) return false;
            if (messageIndex === undefined || messageIndex === null) return true;
            return Number(messageIndex) === cur.pendingIndex;
        },
        isRewriting(messageIndex) {
            const cur = readState();
            if (!cur.running) return false;
            if (messageIndex === undefined || messageIndex === null) return true;
            const idx = Number(messageIndex);
            if (idx === cur.runningJob.index) return true;
            return !cur.runningJob.inplace && Number.isInteger(idx) && idx > cur.runningJob.index;
        },
        shouldDeferPostReply(messageIndex) {
            const cur = readState();
            if (!cur.installed) return false;
            if (cur.running) {
                const job = cur.runningJob;
                if (!job.inplace) {
                    // Non-CC fallback appends a temporary reply after job.index before collapse().
                    if (!job.automatic) return false;
                    if (messageIndex === undefined || messageIndex === null) return true;
                    return Number(messageIndex) >= job.index;
                }
                // Inplace CC mode: defer Draft A while preparing, but allow Rewrite B's own
                // native MESSAGE_RECEIVED(job.index, 'swipe') while job.generating is active.
                if (job.generating) return false;
                if (!job.automatic) return false;
                if (messageIndex === undefined || messageIndex === null) return true;
                return Number(messageIndex) === job.index;
            }
            if (!cur.auto || !cur.pending) return false;
            if (messageIndex === undefined || messageIndex === null) return true;
            return Number(messageIndex) === cur.pendingIndex;
        },
        getActiveJob() {
            const job = readState().runningJob;
            if (!job) return null;
            return {
                id: job.id,
                index: job.index,
                inplace: Boolean(job.inplace),
                automatic: Boolean(job.automatic),
            };
        },
        subscribe(listener) {
            if (typeof listener !== 'function') return () => {};
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
    };

    globalThis.AutoRewriteAPI = api;
    globalThis[AUTO_REWRITE_API_SYMBOL] = api;

    return {
        api,
        notify: emit,
        uninstall() {
            listeners.clear();
            if (globalThis.AutoRewriteAPI === api) delete globalThis.AutoRewriteAPI;
            if (globalThis[AUTO_REWRITE_API_SYMBOL] === api) delete globalThis[AUTO_REWRITE_API_SYMBOL];
        },
    };
}

function extractMessageContent(msg) {
    if (!msg || typeof msg !== 'object') return '';
    if (typeof msg.content === 'string') return msg.content;
    if (Array.isArray(msg.content)) {
        return msg.content.map(part => (typeof part === 'string' ? part : part?.text || '')).join('\n');
    }
    return '';
}

/**
 * Returns true if a CHAT_COMPLETION_SETTINGS_READY payload belongs to a foreign
 * background/side-panel caller (such as Story Oracle's Theater / Live-Preset engine)
 * rather than Auto-Rewrite's active SillyTavern generation.
 */
export function isForeignSettingsReady(data, job, ctx) {
    if (!data || typeof data !== 'object') return true;
    if (data.dryRun === true || data.type === 'quiet') return true;
    if (data._storyOracle || data.soOwn || data._lorecodex) return true;

    if (job?.inplace) {
        const tail = Array.isArray(ctx?.chat) ? ctx.chat.slice(job.index + 1) : [];
        const inToolContinuation = tail.some(m => Array.isArray(m?.extra?.tool_invocations));
        // Native inplace swipe always passes type='swipe', whereas Story Oracle's
        // soThrPresetSend passes type='normal'.
        if (!inToolContinuation && typeof data.type === 'string' && data.type && data.type !== 'swipe') {
            return true;
        }
    }

    // If Story Oracle is simultaneously active and the outgoing prompt carries messages
    // without Auto-Rewrite's injected feedback text, treat it as Story Oracle's own call.
    const expectedFeedback = (job?.inplace ? job.inplaceFeedback : job?.feedback?.mes)?.trim?.() || '';
    if (expectedFeedback && oraclePostReplyBusy() && Array.isArray(data.messages) && data.messages.length > 0) {
        const snippet = expectedFeedback.slice(0, Math.min(48, expectedFeedback.length));
        const matched = data.messages.some(msg => extractMessageContent(msg).includes(snippet));
        if (!matched) return true;
    }

    return false;
}

/** Strip Story Oracle Theater HTML snapshots from Draft A before feeding it into rewrite prompt. */
export function stripOraclePromptArtifacts(text) {
    if (typeof text !== 'string' || !text) return text ?? '';
    return text.replace(THEATER_SNAPSHOT_STRIP_RE, '').trimEnd();
}

/**
 * Build a swipe_info entry while preserving per-swipe metadata (such as Story Oracle's
 * swipe_info[swipeId].extra.story_oracle_fix) and stripping transient transaction records.
 */
export function buildPreservedSwipeInfo(message, swipeId = null) {
    const existingSwipeInfo = Number.isInteger(swipeId) ? message?.swipe_info?.[swipeId] : null;
    const swipeExtra = existingSwipeInfo?.extra && typeof existingSwipeInfo.extra === 'object'
        ? clone(existingSwipeInfo.extra)
        : {};
    const topExtra = message?.extra && typeof message.extra === 'object'
        ? clone(message.extra)
        : {};
    const mergedExtra = { ...swipeExtra, ...topExtra };
    for (const key of TRANSIENT_EXTRA_KEYS) delete mergedExtra[key];
    return {
        send_date: message?.send_date ?? existingSwipeInfo?.send_date,
        gen_started: message?.gen_started ?? existingSwipeInfo?.gen_started,
        gen_finished: message?.gen_finished ?? existingSwipeInfo?.gen_finished,
        extra: mergedExtra,
    };
}

/**
 * Sanitize finalized rewrite message.extra:
 * - Removes stale display_text render cache (so LWB/Oracle/ST re-renders the new rewrite prose)
 * - Removes inherited story_oracle_fix marker from the newly generated rewrite swipe
 * - Preserves Fate-Director's floor badge (extra.fate_director) from source/original
 */
export function sanitizeSettledRewriteExtra(final, source, original) {
    if (!final || typeof final !== 'object') return;
    final.extra ??= {};
    delete final.extra.display_text;
    delete final.extra.story_oracle_fix;
    for (const key of TRANSIENT_EXTRA_KEYS) delete final.extra[key];

    const fateBadge = source?.extra?.fate_director ?? original?.extra?.fate_director;
    if (fateBadge !== undefined && final.extra.fate_director === undefined) {
        final.extra.fate_director = clone(fateBadge);
    }
}

/**
 * Coordinate with Fate-Director (Fate & Weave) so rewrites neither reroll locked
 * 1d100 dice/cards on inplace swipes nor double-advance beat/foreshadow counters on fallback turns.
 */
export function acquireFateDirectorGuard(ctx, { inplace = true } = {}) {
    if (!ctx || typeof ctx !== 'object') return { cueText: '', release() {} };

    if (inplace) {
        const gs = ctx.extensionSettings?.fate_director;
        if (!gs || typeof gs !== 'object') return { cueText: '', release() {} };
        const hadSwipePolicy = Object.hasOwn(gs, 'swipePolicy');
        const prevSwipePolicy = gs.swipePolicy;
        const hadArcReroll = Object.hasOwn(gs, 'arcRerollOnSwipe');
        const prevArcReroll = gs.arcRerollOnSwipe;
        gs.swipePolicy = 'lock';
        gs.arcRerollOnSwipe = false;
        let released = false;
        return {
            cueText: '',
            release() {
                if (released) return;
                released = true;
                if (gs.swipePolicy === 'lock') {
                    if (hadSwipePolicy) gs.swipePolicy = prevSwipePolicy;
                    else delete gs.swipePolicy;
                }
                if (gs.arcRerollOnSwipe === false) {
                    if (hadArcReroll) gs.arcRerollOnSwipe = prevArcReroll;
                    else delete gs.arcRerollOnSwipe;
                }
            },
        };
    }

    const cs = ctx.chatMetadata?.fate_director;
    if (!cs || typeof cs !== 'object') return { cueText: '', release() {} };
    const snapshot = clone(cs);
    const cueText = (typeof cs.lastTurnReport?.composedPrompt === 'string' && cs.lastTurnReport.composedPrompt.trim())
        ? cs.lastTurnReport.composedPrompt.trim()
        : (typeof cs.lastTurnLock?.decision?.cueText === 'string' ? cs.lastTurnLock.decision.cueText.trim() : '');
    cs.skipNextTurn = true;
    if (cs.activeArc && typeof cs.activeArc === 'object') {
        cs.activeArc.paused = true;
    }
    let released = false;
    return {
        cueText,
        release() {
            if (released) return;
            released = true;
            if (ctx.chatMetadata && typeof ctx.chatMetadata === 'object') {
                ctx.chatMetadata.fate_director = clone(snapshot);
            }
        },
    };
}

function entryNumber(comment) {
    if (comment === '剧情指导') return 1;
    const n = Number(String(comment).slice('剧情指导'.length));
    return Number.isFinite(n) ? n : 1;
}

function cleanOutlineChunk(text, maxLen = 1400) {
    if (typeof text !== 'string') return '';
    const cleaned = text
        .replace(/^[━─═]{4,}\s*$/gm, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    if (!cleaned) return '';
    return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

function extractOutlineBlocks(rawContent) {
    const content = String(rawContent || '').trim();
    if (!content) return [];
    const blockRe = /<([a-z_][a-z0-9_-]*)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi;
    const blocks = [];
    let match;
    while ((match = blockRe.exec(content))) {
        const tag = match[1].toLowerCase();
        if (tag === 'pre' || tag === 'think' || tag === 'thinking') continue;
        blocks.push({ tagName: match[1], raw: match[0], body: match[2].trim() });
    }
    if (blocks.length) return blocks;
    return [{ tagName: 'plot_outline', raw: content, body: content }];
}

export function parsePlotOutlineSections(rawContent, meta = {}) {
    const blocks = extractOutlineBlocks(rawContent);
    if (!blocks.length) return [];

    return blocks.map(block => {
        const { tagName, raw, body } = block;
        const lowerTag = tagName.toLowerCase();
        const grabSections = headingPattern => {
            const re = new RegExp(`(?:^|\\n)##\\s*([^\\n]*?(?:${headingPattern})[^\\n]*)\\n([\\s\\S]*?)(?=\\n(?:[━─═]{4,}\\s*\\n)?##\\s|$)`, 'gi');
            const matches = [];
            let m;
            while ((m = re.exec(body))) {
                const title = cleanOutlineChunk(m[1], 120);
                const sectionBody = cleanOutlineChunk(m[2], 1200);
                if (sectionBody) matches.push({ title, body: sectionBody });
            }
            return matches;
        };

        const headerParts = grabSections('当前章节|章节定位|世界状态|WORLD STATE|第.+?卷[：:]|第.+?篇[：:]|文学基因|作品风格|LITERARY DNA');
        const beatParts = grabSections(
            '必须触发|MUST|中间可发生|过渡情节|过渡事件|互动切口|互动|建议触发|SHOULD|世界自转|时间推进|WORLD CLOCK|热切入|开场切入|HOT DROP|线索|CLUE LOGIC|'
            + '章节完结|完结条件|结局矩阵|ENDING MATRIX|十章|NARRATIVE BEATS|状态追踪|人物状态|关系进展|HEROINE METRICS|'
            + '核心冲突|CORE TABOO|五卷|VOLUME ROADMAP|角色推进|攻略顺序|HAREM ROADMAP|目标锚点|终极征服|宏观目标|MACRO GOALS|宏观禁忌|注意事项|写作底线',
        );
        const gmParts = grabSections(
            'GM专用|GM\\s*知识库|幕后背景|未公开真相|FORBIDDEN LAYER|禁止泄露|结局锁定|暗线[：:\\s]|暗中发生|UNDERCURRENT|秘密|SECRETS|信息差',
        );

        // Also capture inline completion progress floor requirements if embedded inside another heading
        let minProgressReq = '';
        const progressMatch = body.match(/(?:最低推进要求|章节完结最低进度|防速通锁)[：:]\s*([\s\S]*?)(?=\n[━─═]{4,}|\n##\s|$)/i);
        if (progressMatch) {
            minProgressReq = cleanOutlineChunk(progressMatch[1], 500);
        }

        const chapterHeader = headerParts.map(s => `【${s.title}】${s.body}`).join('\n');
        const beatChunks = beatParts.map(s => `【${s.title}】\n${s.body}`);
        if (minProgressReq && !beatChunks.some(chunk => chunk.includes(minProgressReq.slice(0, 16)))) {
            beatChunks.push(`【章节完结前的最低推进要求】\n${minProgressReq}`);
        }
        const mustBeats = beatChunks.join('\n\n')
            || (!chapterHeader && !gmParts.length ? cleanOutlineChunk(body, 1400) : '');
        const gmHidden = gmParts.map(s => `【${s.title}】${s.body}`).join('\n');

        const kindLabel = lowerTag === 'arc_outline'
            ? '长篇阶段规划大纲'
            : lowerTag === 'volume_outline'
                ? '分卷剧情大纲'
                : '当前章节大纲';

        return {
            bookName: meta.bookName || '',
            comment: meta.comment || '',
            tagName,
            kindLabel,
            content: raw,
            chapterHeader: meta.chapterHeader || chapterHeader,
            mustBeats: meta.mustBeats || mustBeats,
            gmHidden: meta.gmHidden || gmHidden,
        };
    }).filter(item => item.chapterHeader || item.mustBeats || item.gmHidden || item.content);
}

function normalizeBookName(name) {
    return String(name ?? '')
        .normalize('NFC')
        .replace(/[\/\\?<>:*|"\u0000-\u001f\u0080-\u009f]/g, '')
        .replace(/\s+/g, ' ')
        .replace(/[. ]+$/, '')
        .trim()
        .toLowerCase();
}

function safeBookName(name) {
    return String(name ?? '').replace(/[《》]/g, '').replace(/\s+/g, ' ').trim();
}

async function listExistingWorldbookNames(ctx, helper) {
    const names = new Set();
    const add = value => {
        const list = Array.isArray(value) ? value : (value && typeof value === 'object' ? Object.values(value) : []);
        for (const item of list) {
            const n = typeof item === 'string' ? item : (item?.name || item?.file_id || item?.id);
            if (typeof n === 'string' && n) names.add(n);
        }
    };
    const sources = [helper, ctx, ...getWindowCandidates()].filter((src, i, arr) => src && arr.indexOf(src) === i);
    for (const src of sources) {
        for (const fn of ['getWorldbookNames', 'getLorebooks', 'getWorldInfoNames']) {
            if (typeof src[fn] === 'function') {
                try { add(await src[fn]()); } catch { /* ignore individual source errors */ }
            }
        }
        try { add(src.world_names); } catch { /* ignore */ }
    }
    return [...names];
}

async function resolvePlotGuideBookName(wanted, ctx, helper) {
    const names = await listExistingWorldbookNames(ctx, helper);
    if (!names.length) return null;
    if (names.includes(wanted)) return wanted;
    const target = normalizeBookName(wanted);
    const hit = names.find(n => normalizeBookName(n) === target);
    if (hit) return hit;
    const safeTarget = normalizeBookName(safeBookName(wanted));
    if (safeTarget && safeTarget !== target) {
        const safeHit = names.find(n => normalizeBookName(n) === safeTarget);
        if (safeHit) return safeHit;
    }
    return null;
}

async function readBookEntriesWithFallback(bookName, ctx, helper) {
    if (helper && typeof helper.getLorebookEntries === 'function') {
        try {
            const data = await helper.getLorebookEntries(bookName);
            if (Array.isArray(data)) return data;
        } catch { /* fall back to native loadWorldInfo */ }
    }
    if (typeof ctx?.loadWorldInfo === 'function') {
        try {
            const data = await ctx.loadWorldInfo(bookName);
            if (data) return Array.isArray(data) ? data : Object.values(data.entries || {});
        } catch { /* ignore */ }
    }
    return null;
}

async function readFallbackActivePlotGuides(ctx) {
    const name2 = typeof ctx?.name2 === 'string' ? ctx.name2.trim() : '';
    if (!name2) return [];
    const wantedBookName = `${name2}-剧情指导`;
    const helper = getTavernHelper();
    if (!helper && typeof ctx?.loadWorldInfo !== 'function') return [];

    let timer;
    try {
        const result = await Promise.race([
            (async () => {
                let bookName = wantedBookName;
                let list = await readBookEntriesWithFallback(bookName, ctx, helper);
                if (!list) {
                    const resolved = await resolvePlotGuideBookName(wantedBookName, ctx, helper);
                    if (resolved && resolved !== bookName) {
                        bookName = resolved;
                        list = await readBookEntriesWithFallback(bookName, ctx, helper);
                    }
                }
                if (!Array.isArray(list)) return [];
                const enabled = list
                    .filter(entry => entry && entry.disable !== true && entry.enabled !== false
                        && typeof entry.comment === 'string' && PLOT_GUIDE_COMMENT_RE.test(entry.comment.trim())
                        && typeof entry.content === 'string' && entry.content.trim())
                    .sort((a, b) => entryNumber(a.comment.trim()) - entryNumber(b.comment.trim()));
                if (!enabled.length) return [];
                const guides = [];
                for (const item of enabled) {
                    guides.push(...parsePlotOutlineSections(item.content, {
                        bookName,
                        comment: item.comment.trim(),
                    }));
                }
                return guides;
            })(),
            new Promise(resolve => { timer = setTimeout(() => resolve([]), PLOT_GUIDE_TIMEOUT_MS); }),
        ]);
        return Array.isArray(result) ? result : [];
    } catch {
        return [];
    } finally {
        clearTimeout(timer);
    }
}

function readFallbackLorePrompt(ctx) {
    const raw = ctx?.extensionPrompts?.lorecodex_context?.value;
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const maxMatch = raw.match(/(?:进度序|防剧透[^\n<=]*|order)\s*<=\s*(\d+)/i);
    const maxOrder = maxMatch ? Number(maxMatch[1]) : null;
    const titleMatch = raw.match(/《([^》\n]{1,60})》/);
    return {
        corpusName: titleMatch ? titleMatch[1] : '',
        maxOrder: Number.isFinite(maxOrder) ? maxOrder : null,
    };
}

function readOracleGuidance(ctx) {
    try {
        const active = getStoryOracleApi()?.guidance?.getActive?.();
        if (active && typeof active.directive === 'string' && active.directive.trim()) {
            return {
                kind: active.kind || 'plan',
                directive: active.directive.trim(),
                intensity: active.intensity || '',
            };
        }
    } catch { /* ignore */ }
    const promptVal = ctx?.extensionPrompts?.story_oracle_plan?.value;
    if (typeof promptVal === 'string' && promptVal.trim()) {
        return {
            kind: 'plan',
            directive: promptVal.trim(),
            intensity: '',
        };
    }
    return null;
}

function readSeqPulseState(ctx, draftText) {
    const promptVal = ctx?.extensionPrompts?.storyOracle_seqPulse?.value;
    const promptActive = typeof promptVal === 'string' && Boolean(promptVal.trim());
    const draftMatch = typeof draftText === 'string' ? draftText.match(SEQ_PULSE_TAG_RE) : null;
    if (!promptActive && !draftMatch) return null;
    return {
        promptActive,
        sampleTag: draftMatch ? draftMatch[0] : '',
    };
}

/**
 * Collect active LoreCodex + Story Oracle + Story Oracle Outline + Fate-Director
 * constraints and compose the depth-0 rewrite alignment appendix.
 * Returns '' in vanilla chats when none of these extensions is active.
 */
export async function buildOracleLoreFeedback(ctx, { draftText = '', fateDirectorCue = '', feedbackText = '' } = {}) {
    if (!ctx || typeof ctx !== 'object') return '';

    let loreCtx = null;
    const loreApi = getLoreCodexApi();
    // 当前角色卡在故事神谕·大纲版里关闭了「检索原作」（例如只参考灵感小说的原创卡）时，
    // 绝不把原作时间线、世界设定或文风当作本卡设定注入重写提示词。
    let canonOff = false;
    try {
        canonOff = getStoryOracleOutlineApi()?.getLoreModes?.()?.enableCanonLookup === false;
    } catch { /* ignore */ }
    if (!canonOff) {
        try {
            loreCtx = loreApi?.getRewriteContext?.() ?? null;
            if (loreCtx && loreCtx.enabled === false) loreCtx = null;
        } catch (error) {
            console.warn('[Auto Rewrite] LoreCodexAPI.getRewriteContext failed', error);
        }
    }

    let lastRetrieval = null;
    if (!canonOff && !loreCtx && loreApi) {
        try {
            lastRetrieval = loreApi.getLastRetrieval?.() ?? null;
        } catch { /* ignore */ }
    }
    const fallbackLore = !canonOff && !loreCtx ? readFallbackLorePrompt(ctx) : null;

    let plotGuides = [];
    if (Array.isArray(loreCtx?.activePlotGuides) && loreCtx.activePlotGuides.length) {
        for (const item of loreCtx.activePlotGuides) {
            if (item?.content) plotGuides.push(...parsePlotOutlineSections(item.content, item));
            else if (item?.chapterHeader || item?.mustBeats || item?.gmHidden) plotGuides.push(item);
        }
    } else if (loreCtx?.activePlotGuide) {
        const g = loreCtx.activePlotGuide;
        if (g.content) plotGuides.push(...parsePlotOutlineSections(g.content, g));
        else if (g.chapterHeader || g.mustBeats || g.gmHidden) plotGuides.push(g);
    }
    if (!plotGuides.length) {
        try {
            const directGuides = getStoryOracleOutlineApi()?.getActivePlotGuides?.();
            if (Array.isArray(directGuides) && directGuides.length) {
                for (const item of directGuides) {
                    if (item?.content) plotGuides.push(...parsePlotOutlineSections(item.content, item));
                    else if (item?.chapterHeader || item?.mustBeats || item?.gmHidden) plotGuides.push(item);
                }
            }
        } catch { /* ignore */ }
    }
    if (!plotGuides.length) {
        plotGuides = await readFallbackActivePlotGuides(ctx);
    }

    const oracleGuidance = readOracleGuidance(ctx);
    const seqPulse = readSeqPulseState(ctx, draftText);
    const fdCue = typeof fateDirectorCue === 'string' ? fateDirectorCue.trim() : '';

    const hasLore = Boolean(
        loreCtx
        || (lastRetrieval && !lastRetrieval.skip && lastRetrieval.snapshot)
        || fallbackLore,
    );
    const hasAnyContext = Boolean(hasLore || plotGuides.length || oracleGuidance || seqPulse || fdCue);
    if (!hasAnyContext) return '';

    const workTitle = loreCtx?.authorStyle?.workTitle
        || loreCtx?.corpusName
        || lastRetrieval?.snapshot?.corpus_name
        || fallbackLore?.corpusName
        || '';
    const authorName = loreCtx?.authorStyle?.authorName || '';
    const proseStyle = loreCtx?.authorStyle?.proseDigestText?.trim?.()
        || loreCtx?.authorStyle?.outlineMandateText?.trim?.()
        || '';
    const rawCoupling = loreCtx?.authorStyle?.stylePlotCouplingText;
    const couplingObj = loreCtx?.authorStyle?.stylePlotCoupling;
    const stylePlotCouplingText = typeof rawCoupling === 'string' && rawCoupling.trim()
        ? rawCoupling.trim()
        : (couplingObj && typeof couplingObj === 'object'
            ? [
                couplingObj.povAndInteriority,
                couplingObj.eventScaleAndCarrier || couplingObj.event_scale_and_carrier,
                couplingObj.subtextAndWindowPaper || couplingObj.subtext_and_window_paper,
                couplingObj.monologueAsPlot && typeof couplingObj.monologueAsPlot === 'string' ? couplingObj.monologueAsPlot : '',
            ].filter(v => typeof v === 'string' && v.trim()).join('；')
            : '');

    const gate = loreCtx?.temporalGate ?? null;
    const maxOrder = gate?.maxOrder
        ?? lastRetrieval?.snapshot?.max_order
        ?? fallbackLore?.maxOrder
        ?? null;
    const orderLabel = gate?.orderLabel || '章节进度';
    const unlockedSummary = gate?.unlockedStageSummary?.trim?.()
        || lastRetrieval?.snapshot?.guide?.trim?.()
        || '';
    const lookaheadAnchors = Array.isArray(gate?.lookaheadAnchors) ? gate.lookaheadAnchors.filter(Boolean) : [];
    const futureInvariants = Array.isArray(gate?.futureInvariants) ? gate.futureInvariants.filter(Boolean) : [];

    const sections = [];

    // 1. Outline adherence & avoiding unrelated new subplots across <arc_outline>, <volume_outline>, <plot_outline>
    const beatLines = [];
    for (const guide of plotGuides) {
        const tagBadge = guide.tagName ? `<${guide.tagName}>` : '';
        const label = [
            guide.kindLabel || '世界书剧情大纲',
            guide.comment ? `「${guide.comment}」` : '',
            tagBadge,
        ].filter(Boolean).join(' ');
        if (guide.chapterHeader) beatLines.push(`- ${label}章节范围：${guide.chapterHeader.replace(/\n+/g, ' / ')}`);
        if (guide.mustBeats) beatLines.push(`- ${label}当前阶段情节安排：\n${guide.mustBeats}`);
        if (guide.gmHidden) {
            beatLines.push(`- ${label}幕后背景与信息差（仅供理解人物动机，以及在环境描写中自然带过极细微的迹象；不要在主视角旁白或不知情人物的台词中直接点破真相）：${guide.gmHidden.replace(/\n+/g, ' ')}`);
        }
    }
    if (oracleGuidance) {
        beatLines.push(`- 故事神谕当前剧情引导（${oracleGuidance.kind}${oracleGuidance.intensity ? ` · ${oracleGuidance.intensity}` : ''}）：${oracleGuidance.directive}`);
    }
    if (fdCue) {
        beatLines.push(`- 本轮行动与事件判定结果（重写时请沿用与初稿一致的判定结果与事件走向，不要重新改判）：\n${fdCue}`);
    }
    beatLines.push('- 衔接与舒缓节奏要求：以上大纲安排与剧情引导属于本轮已经确定的故事方向。重写时请保持舒缓、低密度的推进节奏，贴合当前作品与原作作者的风格自然展开本阶段安排的中间情节与互动空间，不要匆忙跨时间跳过中间情节或提前赶向后续阶段；初稿中符合当前阶段安排的情节推进应当保留并写得更自然可信，若初稿偏离了当前阶段安排则自然拉回，同时不要凭空开启无关的新支线。');
    sections.push(`1. 【遵循当前大纲安排，不要另起无关支线】\n${beatLines.join('\n')}`);

    // 2. Character consistency, knowledge limits & player-character autonomy
    const charLines = [
        '- 人物的言行、态度变化与互动方式必须符合角色卡和原作设定中的性格、经历、身份分寸与当下处境（包括亲密或紧张情节中也要延续人物原本的说话习惯与具体想法），不要把人物写成单一的性格标签，不要让人物失去应有的判断力与分寸、无缘无故示好或过早顺从，不要写成句句争辩的对话，也不要无依据讨好{{user}}或刻意贬低其他人物。',
        '- 保护玩家角色设定与自主权：不要凭空编造“玩家角色自身能力失控、力量反噬、特殊体质泄露招灾”这类来自玩家角色内部的生硬危机（除非用户或既有设定明确要求），故事中的阻碍与冲突应当来自外部处境与人物之间的真实利益分歧；不要替玩家角色擅自决定未经用户表示的言行与选择。',
    ];
    if (maxOrder !== null && maxOrder > 0) {
        charLines.push(`- 人物当前的已知范围（当前进度不超过 ${orderLabel} ${maxOrder}）：所有在场人物（包括主角与其他角色）只知道当前阶段及以前已经发生的事，不要让任何人物提前知晓或暗示 ${orderLabel} ${maxOrder} 之后才会揭晓的隐情与后续发展。`);
    }
    sections.push(`2. 【贴合人物原有性格、已知范围与玩家角色自主权】\n${charLines.join('\n')}`);

    // 3. Stage progression boundary, non-contradiction with later plot & multi-POV canon fidelity
    const gateLines = [];
    if (unlockedSummary) {
        gateLines.push(`- 当前已发生的原作阶段背景：${unlockedSummary}`);
    }
    if (maxOrder !== null && maxOrder > 0) {
        gateLines.push(`- 当前进度上限（${orderLabel} <= ${maxOrder}）：请严格停留在当前章节的时间与场景范围内展开过渡情节，不要为了追求戏剧冲突，把 ${orderLabel} ${maxOrder} 之后才会出现的原作重要场面、关键转折或秘密揭晓提前写进本轮正文。`);
    } else {
        gateLines.push('- 循序推进要求：请停留在当前场景与章节时间范围内扎实展开，不要为了追求戏剧冲突而把后期才会出现的重要情节提前搬到本轮，也不要跨阶段快进人物关系。');
    }
    if (lookaheadAnchors.length) {
        const formattedAnchors = lookaheadAnchors.slice(0, 5)
            .map(a => `  · [${orderLabel} ${a.order}] ${a.title}${a.preconditionHint ? `（可做的自然铺垫：${a.preconditionHint}）` : ''}`)
            .join('\n');
        gateLines.push(`- 后续章节才会发生的情节（本章不要提前写出，仅可在不点破的前提下做自然的前置铺垫）：\n${formattedAnchors}`);
    }
    if (futureInvariants.length) {
        const formattedInv = futureInvariants.slice(0, 6).map(item => `  · ${item}`).join('\n');
        gateLines.push(`- 避免与后续剧情冲突（重写时不要写出违背以下事实的情节）：\n${formattedInv}`);
    }
    gateLines.push('- 原作多视角情节与因果变化：遇到原作既有的情节（尤其是{{user}}不在场的多视角或场外事件），只要{{user}}此前没有实质改变事件的起因与前提条件，就应如实呈现原作的事件脉络与人物各自的选择，不要无故删改或强行让所有事情围着{{user}}转；只有当{{user}}确实改变了前置条件时，才顺着人物原本的性格推演合理的后续变化。');
    sections.push(`3. 【把握当前剧情进度，不与后续情节冲突，如实呈现多视角脉络】\n${gateLines.join('\n')}`);

    // 4. Original author writing style, natural language & tag format rules
    const styleLines = [];
    if (proseStyle || stylePlotCouplingText || workTitle) {
        const header = workTitle
            ? `《${workTitle}》${authorName ? `（原作者：${authorName}）` : ''}`
            : '当前作品原作';
        styleLines.push(`- 以原作者写作风格为准：重写稿的叙述语气、句式节奏、对话与旁白比重、心理描写方式以及事件规模，应当贴合${header}原本的写法${proseStyle ? `——${proseStyle}` : ''}。`);
        if (stylePlotCouplingText) {
            styleLines.push(`- 本作写法与情节安排的配合特点：${stylePlotCouplingText}`);
        }
        styleLines.push('- 保留与文风一体的叙事特色：当作品本身依靠细腻的第一人称内心活动、察言观色、顾及现场气氛或言外之意来推动情节时（例如《春物》这类作品），人物迂回的自嘲想法、借玩笑掩饰真心的对话以及看破不说破的停顿留白本身就是情节的核心——如果与通用修改意见中“减少心理活动、删减比喻修饰、不要给普通停顿赋予含义”的建议不一致，一律以本作原作者的写法为准（只删去虚假的套话、机械拆解的细微动作与无依据讨好{{user}}的内容，不要把未说破的心思强行改写成直接挑明，也不要把人物标志性的内心活动删成干瘪的直白叙述）。');
    }
    styleLines.push('- 自然用语要求：正文与审稿分析使用贴合故事背景的自然语言，避免出现网络黑话、圈层术语或评论腔套话（除非角色自身设定原本就使用这类词汇）。');
    const usesPreBlock = /<pre\b/i.test(feedbackText);
    if (usesPreBlock || plotGuides.length || seqPulse) {
        styleLines.push('- 标签解析注意事项：如果本轮输出包含 <pre>...</pre> 审稿分析，在 pre 标签内部不要出现任何尖括号 < 或 >（提到 plot_outline、volume_outline、arc_outline、so_seq、UpdateVariable 等标签或区块名称时一律只写纯字母或中文名），以免干扰标签提取与页面显示。');
    }
    if (seqPulse) {
        styleLines.push(`- 保留末尾进度状态标签：当前开启了故事神谕的序列进度记录功能，请在新正文最末尾按系统要求原样保留并如实输出一行 <so_seq>拍=… 码=… 状态=…</so_seq> 标签${seqPulse.sampleTag ? `（可参照初稿标签格式：${seqPulse.sampleTag.replace(/[<>]/g, '')}，输出时保留完整闭合的 so_seq 标签）` : ''}，不要把它当成正文以外的多余内容删去。`);
    }
    sections.push(`4. 【贴合原作者写作风格、语言自然度与标签格式要求】\n${styleLines.join('\n')}`);

    return `\n\n【剧情阶段、人物设定与原作者文风参考（重写时请一并遵守）】\n${sections.join('\n\n')}`;
}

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

        const headerParts = grabSections('当前章节|章节定位|世界状态快照|WORLD STATE|第.+?卷[：:]|第.+?篇[：:]|文学基因|LITERARY DNA');
        const beatParts = grabSections(
            '必须触发事件|MUST|建议触发事件|SHOULD|世界自转推进表|WORLD CLOCK|热切入引信|HOT DROP|线索逻辑网|CLUE LOGIC|'
            + '章节完结的硬性门槛|结局矩阵|ENDING MATRIX|十章推演节拍器|NARRATIVE BEATS|女主状态追踪|HEROINE METRICS|'
            + '核心冲突与禁忌感|CORE TABOO|五卷战略规划|VOLUME ROADMAP|猎物图鉴与攻略顺序|HAREM ROADMAP|终极征服锚点|MACRO GOALS|宏观禁忌',
        );
        const gmParts = grabSections(
            'GM专用|GM\\s*知识库|FORBIDDEN LAYER|禁止泄露给玩家视角|结局锁定逻辑总览|暗线[：:\\s]|UNDERCURRENT|秘密与物品栏|SECRETS|信息差',
        );

        // Also capture inline 防速通锁 if embedded inside another heading
        let antiSpeedrun = '';
        const speedrunMatch = body.match(/防速通锁[：:]\s*([\s\S]*?)(?=\n[━─═]{4,}|\n##\s|$)/i);
        if (speedrunMatch) {
            antiSpeedrun = cleanOutlineChunk(speedrunMatch[1], 500);
        }

        const chapterHeader = headerParts.map(s => `【${s.title}】${s.body}`).join('\n');
        const beatChunks = beatParts.map(s => `【${s.title}】\n${s.body}`);
        if (antiSpeedrun && !beatChunks.some(chunk => chunk.includes('防速通锁'))) {
            beatChunks.push(`【防速通锁】\n${antiSpeedrun}`);
        }
        const mustBeats = beatChunks.join('\n\n')
            || (!chapterHeader && !gmParts.length ? cleanOutlineChunk(body, 1400) : '');
        const gmHidden = gmParts.map(s => `【${s.title}】${s.body}`).join('\n');

        const kindLabel = lowerTag === 'arc_outline'
            ? '分篇宏观战略大纲'
            : lowerTag === 'volume_outline'
                ? '分卷剧情推演大纲'
                : '当前章节剧情大纲';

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

async function readFallbackActivePlotGuides(ctx) {
    const name2 = typeof ctx?.name2 === 'string' ? ctx.name2.trim() : '';
    if (!name2) return [];
    const bookName = `${name2}-剧情指导`;
    const helper = getTavernHelper();
    const loader = helper
        ? () => helper.getLorebookEntries(bookName)
        : (typeof ctx?.loadWorldInfo === 'function' ? () => ctx.loadWorldInfo(bookName) : null);
    if (!loader) return [];

    let timer;
    try {
        const data = await Promise.race([
            Promise.resolve().then(loader).catch(() => null),
            new Promise(resolve => { timer = setTimeout(() => resolve(null), PLOT_GUIDE_TIMEOUT_MS); }),
        ]);
        if (!data) return [];
        const list = Array.isArray(data) ? data : Object.values(data.entries || {});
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
    try {
        loreCtx = loreApi?.getRewriteContext?.() ?? null;
        if (loreCtx && loreCtx.enabled === false) loreCtx = null;
    } catch (error) {
        console.warn('[Auto Rewrite] LoreCodexAPI.getRewriteContext failed', error);
    }

    let lastRetrieval = null;
    if (!loreCtx && loreApi) {
        try {
            lastRetrieval = loreApi.getLastRetrieval?.() ?? null;
        } catch { /* ignore */ }
    }
    const fallbackLore = !loreCtx ? readFallbackLorePrompt(ctx) : null;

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

    // 1. Beat fidelity & anti-subplot-drift across <arc_outline>, <volume_outline>, <plot_outline>
    const beatLines = [];
    for (const guide of plotGuides) {
        const tagBadge = guide.tagName ? `<${guide.tagName}>` : '';
        const label = [
            guide.kindLabel || '世界书剧情大纲',
            guide.comment ? `「${guide.comment}」` : '',
            tagBadge,
        ].filter(Boolean).join(' ');
        if (guide.chapterHeader) beatLines.push(`- ${label}定位：${guide.chapterHeader.replace(/\n+/g, ' / ')}`);
        if (guide.mustBeats) beatLines.push(`- ${label}核心推进/锁与禁忌：\n${guide.mustBeats}`);
        if (guide.gmHidden) {
            beatLines.push(`- ${label}幕后暗线与信息差（GM专用/禁泄密层：仅供校准NPC真实动机与投放极微弱环境涟漪，绝对禁止在主视角旁白或未知情角色口中直接透露真相）：${guide.gmHidden.replace(/\n+/g, ' ')}`);
        }
    }
    if (oracleGuidance) {
        beatLines.push(`- 故事神谕当前引导（${oracleGuidance.kind}${oracleGuidance.intensity ? ` · ${oracleGuidance.intensity}` : ''}）：${oracleGuidance.directive}`);
    }
    if (fdCue) {
        beatLines.push(`- 本轮命运织机锁定裁决（保持与初稿同一骰点与导演节拍，勿重掷或偏离）：\n${fdCue}`);
    }
    beatLines.push('- 节拍保真原则：上方大纲节点（含必触发事件、世界自转推进表T节点、防速通锁、十章节拍器与五卷蓝图）及导演引导属于本轮既定编排锚点。初稿中凡贴合当前节拍的事件推进，重写时必须保留并写得更自然扎实，绝不可将其误判为“事先排练”而删改偏航；若初稿偏离了当前节拍则应自然拉回。保留初稿中自然鲜活的生活化细节，严禁在重写时节外生枝乱开新支线。');
    sections.push(`1. 【大纲节拍保真与禁乱开新剧情】\n${beatLines.join('\n')}`);

    // 2. Character anti-OOC, epistemic boundary & player-character trait protection
    const oocLines = [
        '- 角色言行、情绪转折与博弈反应必须严格立于角色卡与原著既定性格、社会地位智商、经历与当下处境（含亲密/高压戏份亦须延续原有性格与具体内心念头），严禁退化为刻板性格标签、降智倒贴、工具人助攻、辩论赛式台词或无依据媚{{user}}/贬低配角套路。',
        '- 玩家角色特质保护与自主权红线：严禁凭空编造“玩家角色自身能力失控、力量暴走反噬、体质泄露招灾”等廉价内部恶意冲突（除非用户或既定设定明确要求），困境与阻力只能来自外部局势与NPC真实利益碰撞；严禁替玩家角色擅自预设未授权的言行与重大抉择。',
    ];
    if (maxOrder !== null && maxOrder > 0) {
        oocLines.push(`- 阶段认知上限（${orderLabel} <= ${maxOrder}）：所有在场角色（含主角与NPC）绝不可未卜先知地知晓或暗示超过 ${orderLabel} ${maxOrder} 的未发生事件与幕后真相。`);
    }
    sections.push(`2. 【角色性格防 OOC、玩家特质保护与认知边界】\n${oocLines.join('\n')}`);

    // 3. Anti-premature famous scenes, temporal gate & multi-POV canon fidelity
    const gateLines = [];
    if (unlockedSummary) {
        gateLines.push(`- 当前已解锁原著阶段参考：${unlockedSummary}`);
    }
    if (maxOrder !== null && maxOrder > 0) {
        gateLines.push(`- 时序门控铁律（当前解锁上限：${orderLabel} <= ${maxOrder}）：严格停留在当前时间跨度与场景边界内推进过渡，绝对禁止为了凑戏剧高潮而偷懒把后期未解锁的原著名场面、重大揭秘或终局冲突提前搬运到本轮上演！`);
    } else {
        gateLines.push('- 防抢跑铁律：严格停留在当前场景与章节时间跨度内，严禁为了凑高潮而偷懒提前搬运后期名场面或跨阶段快进关系。');
    }
    if (lookaheadAnchors.length) {
        const formattedAnchors = lookaheadAnchors.slice(0, 5)
            .map(a => `  · [${orderLabel} ${a.order}] ${a.title}${a.preconditionHint ? `（仅允许前置铺垫：${a.preconditionHint}）` : ''}`)
            .join('\n');
        gateLines.push(`- 后续锁定前瞻锚点（严禁在本轮提前触发，仅允许顺势铺垫前置条件）：\n${formattedAnchors}`);
    }
    if (futureInvariants.length) {
        const formattedInv = futureInvariants.slice(0, 6).map(item => `  · ${item}`).join('\n');
        gateLines.push(`- 后续剧情零冲突红线（严禁写出违背以下前提的情节）：\n${formattedInv}`);
    }
    gateLines.push('- 多视角原著还原与蝴蝶效应裁决：涉及原著既定情节（尤指{{user}}不在场的多视角/场外脉络）且{{user}}此前并未实质改变因果前提时，必须忠实还原原著脉络与角色自身抉择，绝不无故删改或强行围着{{user}}转；仅当{{user}}已确凿改变前置因果时，才按角色本性推演合理的蝴蝶效应。');
    sections.push(`3. 【严禁提前触发后期名场面·防冲突与多视角还原】\n${gateLines.join('\n')}`);

    // 4. Author style & plot isomorphism priority, <pre> angle-bracket safety & <so_seq> tag preservation
    const styleLines = [];
    if (proseStyle || stylePlotCouplingText || workTitle) {
        const header = workTitle
            ? `《${workTitle}》${authorName ? `（原作者：${authorName}）` : ''}`
            : '当前作品原著';
        styleLines.push(`- 原著文风与剧情同构保真（最高文风优先级）：重写稿的叙事腔调、句式呼吸、对话与旁白配比、心理描写质感及事件尺度必须贴合${header}的真实叙事语法${proseStyle ? `——${proseStyle}` : ''}。`);
        if (stylePlotCouplingText) {
            styleLines.push(`- 本作文风—剧情耦合特征：${stylePlotCouplingText}`);
        }
        styleLines.push('- 文风即剧情机制保护（反机械极简）：文风与剧情推进机制强绑定。当原作属于强第一人称内心独白/吐槽解构、潜台词试探、“读空气”或微日常张力流派（如《春物》式叙事）时，主角特有的迂回独白、自嘲比喻、言不由衷的插科打诨以及“看破不说破”的留白停顿本身就是核心剧情载体——若与通用修改意见中的“精简心理活动 / 删减比喻修饰 / 不赋予普通停顿与眼神深意”冲突，一律以原作者文风与潜台词机制为最高优先级（只剔除虚假的AI套话、监控式机械微动作与无依据媚{{user}}，严禁把潜台词拉扯与窗户纸改写成直白摊牌，也严禁把标志性独白削成干瘪现代白描）！');
    }
    const usesPreBlock = /<pre\b/i.test(feedbackText);
    if (usesPreBlock || plotGuides.length || seqPulse) {
        styleLines.push('- 解析与正则安全铁律：若本轮输出包含 <pre>...</pre> 审稿分析，在 pre 标签内部严禁出现任何尖括号 < 或 >（提及 plot_outline、volume_outline、arc_outline、so_seq、UpdateVariable 等标签或区块名时一律只写纯字母或中文名），严防污染标签提取与显示正则。');
    }
    if (seqPulse) {
        styleLines.push(`- 落拍感应标签保留约定：当前启用了故事神谕序列落拍协议，请在新正文最末尾按系统要求原样保留并如实输出单行 <so_seq>拍=… 码=… 状态=…</so_seq> 标签${seqPulse.sampleTag ? `（参考初稿标签格式：${seqPulse.sampleTag.replace(/[<>]/g, '')}，重写后须带完整 so_seq 闭合标签）` : ''}，切勿当作正文外废话省略。`);
    }
    if (styleLines.length) {
        sections.push(`4. 【原作者文风对齐与标签安全规范】\n${styleLines.join('\n')}`);
    }

    return `\n\n【剧情编排·角色防OOC·时序边界与原著文风对齐（重写硬约束）】\n${sections.join('\n\n')}`;
}

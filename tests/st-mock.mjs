import { registerHooks } from 'node:module';

export const stHostState = {
    core: {
        isChatSaving: false,
        is_send_press: false,
        swipeState: 'none',
        user_avatar: 'user.png',
        extension_prompt_types: { IN_CHAT: 1 },
        extension_prompt_roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
        redisplayChat: async () => {},
    },
    pendingAttachment: false,
    ctx: null,
};

export function createEventBus() {
    const map = new Map();
    return {
        on(type, fn) {
            if (!map.has(type)) map.set(type, []);
            map.get(type).push(fn);
        },
        removeListener(type, fn) {
            const list = map.get(type);
            if (!list) return;
            const idx = list.indexOf(fn);
            if (idx >= 0) list.splice(idx, 1);
        },
        async emit(type, ...args) {
            const list = [...(map.get(type) ?? [])];
            for (const fn of list) {
                await fn(...args);
            }
        },
        listenerCount(type) {
            return (map.get(type) ?? []).length;
        },
    };
}

export function resetMockStHost(overrides = {}) {
    const eventSource = createEventBus();
    const eventTypes = {
        APP_READY: 'app_ready',
        SETTINGS_LOADED: 'settings_loaded',
        SETTINGS_UPDATED: 'settings_updated',
        CHAT_CHANGED: 'chat_changed',
        CHAT_LOADED: 'chat_loaded',
        MAIN_API_CHANGED: 'main_api_changed',
        OAI_PRESET_CHANGED_BEFORE: 'oai_preset_changed_before',
        OAI_PRESET_CHANGED_AFTER: 'oai_preset_changed_after',
        PRESET_CHANGED: 'preset_changed',
        CONNECTION_PROFILE_CREATED: 'connection_profile_created',
        CONNECTION_PROFILE_UPDATED: 'connection_profile_updated',
        CONNECTION_PROFILE_DELETED: 'connection_profile_deleted',
        CONNECTION_PROFILE_LOADED: 'connection_profile_loaded',
        CHATCOMPLETION_MODEL_CHANGED: 'chatcompletion_model_changed',
        CHARACTER_DELETED: 'character_deleted',
        CHARACTER_RENAMED: 'character_renamed',
        GENERATION_STARTED: 'generation_started',
        GENERATION_ENDED: 'generation_ended',
        GENERATION_STOPPED: 'generation_stopped',
        MESSAGE_SENT: 'message_sent',
        USER_MESSAGE_RENDERED: 'user_message_rendered',
        MESSAGE_RECEIVED: 'message_received',
        CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
        MESSAGE_UPDATED: 'message_updated',
        MESSAGE_SWIPED: 'message_swiped',
        MESSAGE_EDITED: 'message_edited',
        MESSAGE_DELETED: 'message_deleted',
        MORE_MESSAGES_LOADED: 'more_messages_loaded',
        CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
    };

    stHostState.core.isChatSaving = false;
    stHostState.core.is_send_press = false;
    stHostState.core.swipeState = 'none';
    stHostState.pendingAttachment = false;

    const extensionPrompts = {};
    const ctx = {
        groupId: null,
        characterId: 0,
        name1: 'User',
        mainApi: 'openai',
        chatId: 'chat-1',
        getCurrentChatId: () => ctx.chatId,
        chat: [],
        chatMetadata: { variables: {} },
        extensionSettings: {},
        extensionPrompts,
        chatCompletionSettings: {
            chat_completion_source: 'openai',
            openai_model: 'gpt-4o',
        },
        characters: [{ avatar: 'char0.png', name: 'Char' }],
        eventSource,
        eventTypes,
        streamingProcessor: null,
        saveSettingsCalls: 0,
        saveChatCalls: 0,
        saveSettingsDebounced() { ctx.saveSettingsCalls += 1; },
        async saveChat() { ctx.saveChatCalls += 1; },
        addOneMessage() {},
        stopGeneration() {},
        substituteParams: text => text,
        setExtensionPrompt(key, value, type, depth, scan, role) {
            extensionPrompts[key] = { value, type, depth, scan, role };
        },
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        swipe: {
            async to(_el, _dir, opts) {
                if (typeof ctx._onSwipeTo === 'function') {
                    return await ctx._onSwipeTo(opts);
                }
            },
        },
        async generate(type, opts) {
            if (typeof ctx._onGenerate === 'function') {
                return await ctx._onGenerate(type, opts);
            }
        },
        ...overrides,
    };

    stHostState.ctx = ctx;

    // Minimal DOM/jQuery stubs for headless Node environment
    globalThis.window ??= globalThis;
    globalThis.requestAnimationFrame ??= cb => setTimeout(cb, 0);
    globalThis.document ??= {
        hidden: false,
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        createElement: () => ({
            className: '',
            style: {},
            classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
            setAttribute() {},
            append() {},
            before() {},
            remove() {},
            addEventListener() {},
            querySelector: () => null,
            querySelectorAll: () => [],
        }),
        addEventListener() {},
        removeEventListener() {},
        body: { append() {}, appendChild() {} },
    };
    globalThis.window.addEventListener ??= () => {};
    globalThis.window.removeEventListener ??= () => {};
    const jqStub = fn => {
        if (typeof fn === 'function') {
            // Do not auto-boot index.js on import unless explicitly requested
            return jqStub;
        }
        return {
            on: () => jqStub,
            off: () => jqStub,
            append: () => jqStub,
            remove: () => jqStub,
        };
    };
    globalThis.jQuery = jqStub;
    globalThis.$ = jqStub;

    return ctx;
}

export function createMockAcuApi(initialFeatures = {}) {
    const featuresState = {
        autoUpdateEnabled: true,
        silentModeEnabled: false,
        desktopPetEnabled: true,
        deskPetJokesEnabled: true,
        deskPetShowRealWork: false,
        continuationPageEnabled: true,
        worldSimulationPageEnabled: false,
        externalImportPageEnabled: true,
        ...initialFeatures,
    };
    const fillStartCbs = [];
    const updateCbs = [];
    let filling = false;
    let triggerUpdateCalls = 0;
    const setHistory = [];

    return {
        _state: featuresState,
        _setHistory: setHistory,
        _setFilling(val) {
            filling = Boolean(val);
            if (filling) fillStartCbs.forEach(cb => cb());
            else updateCbs.forEach(cb => cb({}, { persisted: true }));
        },
        get _triggerUpdateCalls() { return triggerUpdateCalls; },
        get _listenerCounts() {
            return { fillStart: fillStartCbs.length, update: updateCbs.length };
        },
        features: {
            keys: () => Object.keys(featuresState),
            getAll: () => ({ ...featuresState }),
            set(key, value) {
                if (!(key in featuresState)) throw new RangeError(`Unsupported feature: ${key}`);
                if (typeof value !== 'boolean') throw new TypeError('Must be boolean');
                featuresState[key] = value;
                setHistory.push([key, value]);
                return { ...featuresState };
            },
        },
        isTableFillInProgress: () => filling,
        async triggerUpdate() {
            triggerUpdateCalls += 1;
            return true;
        },
        registerTableFillStartCallback(cb) {
            if (typeof cb === 'function' && !fillStartCbs.includes(cb)) fillStartCbs.push(cb);
        },
        unregisterTableFillStartCallback(cb) {
            const idx = fillStartCbs.indexOf(cb);
            if (idx >= 0) fillStartCbs.splice(idx, 1);
        },
        registerTableUpdateCallback(cb) {
            if (typeof cb === 'function' && !updateCbs.includes(cb)) updateCbs.push(cb);
        },
        unregisterTableUpdateCallback(cb) {
            const idx = updateCbs.indexOf(cb);
            if (idx >= 0) updateCbs.splice(idx, 1);
        },
    };
}

const VIRTUAL_MODULES = new Map([
    ['st-virtual:///script.js', `
        const s = globalThis.__ST_HOST_STATE__.core;
        export const extension_prompt_types = s.extension_prompt_types;
        export const extension_prompt_roles = s.extension_prompt_roles;
        export const redisplayChat = (...a) => s.redisplayChat(...a);
        export { s as __core };
        export let isChatSaving = false;
        export let is_send_press = false;
        export let swipeState = 'none';
        export let user_avatar = 'user.png';
        export function __syncCore() {
            isChatSaving = s.isChatSaving;
            is_send_press = s.is_send_press;
            swipeState = s.swipeState;
            user_avatar = s.user_avatar;
        }
    `],
    ['st-virtual:///extensions.js', `
        export function getContext() { return globalThis.__ST_HOST_STATE__.ctx; }
    `],
    ['st-virtual:///constants.js', `
        export const SWIPE_DIRECTION = { LEFT: 'left', RIGHT: 'right' };
        export const SWIPE_SOURCE = { SWIPE_PICKER: 'swipe_picker' };
        export const SWIPE_STATE = { NONE: 'none', SWIPING: 'swiping', EDITING: 'editing' };
    `],
    ['st-virtual:///chats.js', `
        export function hasPendingFileAttachment() { return Boolean(globalThis.__ST_HOST_STATE__.pendingAttachment); }
    `],
    ['st-virtual:///regex-engine.js', `
        export const regex_placement = { USER_INPUT: 1, AI_OUTPUT: 2 };
        export function getRegexedString(str) { return typeof str === 'string' ? str : ''; }
    `],
    ['st-virtual:///preset-manager.js', `
        export function getPresetManager() { return { getCompletionPresetByName: () => ({}) }; }
    `],
    ['st-virtual:///slash-commands.js', `
        export const CONNECT_API_MAP = {
            openai: { selected: 'openai', source: 'openai' },
            custom: { selected: 'openai', source: 'custom' },
        };
    `],
    ['st-virtual:///openai.js', `
        export const model_list = [];
        export const proxies = [];
        export const settingsToUpdate = {
            openai_model: ['#model_openai_select', 'openai_model', '', true],
            custom_model: ['#model_custom_select', 'custom_model', '', true],
            custom_url: ['#custom_api_url_text', 'custom_url', '', true],
            custom_include_headers: ['#custom_include_headers', 'custom_include_headers', '', true],
            custom_include_body: ['#custom_include_body', 'custom_include_body', '', true],
            custom_exclude_body: ['#custom_exclude_body', 'custom_exclude_body', '', true],
        };
        export function getChatCompletionModel(s) {
            const src = s?.chat_completion_source || 'openai';
            const field = src === 'makersuite' ? 'google_model' : src + '_model';
            return s?.[field] || s?.openai_model || 'gpt-4o';
        }
    `],
    ['st-virtual:///swipe-picker.js', `
        export async function openReadOnlySwipePicker() {}
    `],
    ['st-virtual:///ui.js', `
        export function createRewriteUI(opts) {
            globalThis.__LAST_REWRITE_UI_OPTS__ = opts;
            return {
                install() {},
                sync() {},
                refresh() { opts?.getView?.(); },
                openLibrary() {},
                dispose() {},
            };
        }
    `],
]);

globalThis.__ST_HOST_STATE__ = stHostState;

const SPECIFIER_MAP = {
    '../../../../script.js': 'st-virtual:///script.js',
    '../../../extensions.js': 'st-virtual:///extensions.js',
    '../../../constants.js': 'st-virtual:///constants.js',
    '../../../chats.js': 'st-virtual:///chats.js',
    '../../regex/engine.js': 'st-virtual:///regex-engine.js',
    '../../../preset-manager.js': 'st-virtual:///preset-manager.js',
    '../../../slash-commands.js': 'st-virtual:///slash-commands.js',
    '../../../openai.js': 'st-virtual:///openai.js',
    '../../../swipe-picker.js': 'st-virtual:///swipe-picker.js',
};

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (SPECIFIER_MAP[specifier]) {
            return { url: SPECIFIER_MAP[specifier], shortCircuit: true };
        }
        if (specifier === './ui.js' && globalThis.__USE_STUB_UI__) {
            return { url: 'st-virtual:///ui.js', shortCircuit: true };
        }
        return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
        if (VIRTUAL_MODULES.has(url)) {
            return {
                format: 'module',
                source: VIRTUAL_MODULES.get(url),
                shortCircuit: true,
            };
        }
        return nextLoad(url, context);
    },
});

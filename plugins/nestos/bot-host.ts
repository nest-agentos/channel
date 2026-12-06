import type {IncomingMessage, ServerResponse} from 'node:http';
import {randomUUID} from 'node:crypto';
import {audit, ChannelError, errorCode, userReason} from '../../core/diagnostics.ts';
import {object, platforms, type Fields, type Platform} from '../bots/protocol.ts';
import {slack} from '../bots/slack.ts';
import {telegram} from '../bots/telegram.ts';
import {callbackPath, TeamsCallbacks} from '../bots/teams-callbacks.ts';
import {NestOSApplication} from './application.ts';
import {BotOwnership} from './bot-ownership.ts';
import {HostedBot} from './bot-user.ts';
import type {HostedChannelOptions} from './host-user.ts';
import {botSettingsPage, platformNav} from './bot-settings-page.ts';
import {field, html, json, readInput} from './host-response.ts';

export interface BotHostSettings {
    wechat: boolean;
    platforms: readonly Platform[];
    ownershipPath: string;
    teams?: {port: number; origin: string; allowedTenants: readonly string[]};
}

export function createBotHost(settings: BotHostSettings) {
    const callbacks = new TeamsCallbacks();
    const enabled = platforms.filter(name => settings.platforms.includes(name));
    const protocols = {
        slack, telegram,
        discord: async (input: Fields) => (await import('../bots/discord.ts')).discord(input),
        teams: async (input: Fields) => (await import('../bots/teams.ts')).teams(input, callbacks, settings.teams?.allowedTenants ?? []),
    };
    const ownership = enabled.length ? new BotOwnership(settings.ownershipPath) : undefined;
    let closeListener: (() => Promise<void>) | undefined;
    return {
        enabled,
        async start() {if (settings.teams) closeListener = await callbacks.listen(settings.teams.port);},
        async close() {try {await closeListener?.();} finally {ownership?.close();}},
        open(options: HostedChannelOptions) {
            let client: ReturnType<HostedChannelOptions['openApplication']> | undefined;
            const app = async () => new NestOSApplication(await (client ??= options.openApplication().catch(error => {
                client = undefined; throw error;
            })), options.siteOrigin);
            const bots = new Map(enabled.map(platform => [platform, new HostedBot(options, app, platform, ownership!, protocols[platform])]));
            return {
                start: async () => {await Promise.all([...bots.values()].map(bot => bot.start()));},
                close: async () => {
                    const results = await Promise.allSettled([...bots.values()].map(bot => bot.close()));
                    await (await client)?.close();
                    const failed = results.find(result => result.status === 'rejected');
                    if (failed?.status === 'rejected') throw failed.reason;
                },
                handle: (platform: string, request: IncomingMessage, response: ServerResponse, url: URL) =>
                    routeBot(bots.get(platform as Platform), options, settings, enabled, app, request, response, url),
            };
        },
    };
}

async function routeBot(bot: HostedBot | undefined, options: HostedChannelOptions, settings: BotHostSettings, enabled: readonly Platform[],
    app: () => Promise<NestOSApplication>, request: IncomingMessage, response: ServerResponse, url: URL) {
    const id = randomUUID(), started = Date.now();
    let stage = 'read';
    try {
        if (!bot) return json(response, 404, {error: {message: '此平台未启用。'}});
        if (!await options.authorized()) return json(response, 403, {error: {message: '通道授权已撤销。'}});
        if (request.method === 'GET' && url.pathname === '/api/channel')
            return html(response, nonce => botSettingsPage(nonce, options.ownerId, bot.view().platform, enabled, settings.wechat, url.searchParams.get('lang') === 'en'));
        if (request.method === 'GET' && url.pathname === '/api/channel/status')
            return json(response, 200, await viewBot(bot, settings, app, url));
        if (request.method !== 'POST' || url.pathname !== '/api/channel') return json(response, 405, {error: {message: '方法不可用。'}});
        if (request.headers['x-nestos-user'] !== options.ownerId) return json(response, 403, {error: {message: '证书身份已变化，请重新打开设置。'}});
        const input = await readInput(request);
        const action = actionName(input.command);
        stage = action;
        const result = await dispatch(bot, action, input, id);
        audit(bot.view().platform + '.settings.' + stage, id, started);
        json(response, 200, {result, state: projectStatus(bot, settings)});
    } catch (error) {
        audit('bot.settings.' + stage, id, started, error);
        json(response, error instanceof ChannelError ? 400 : 500, {error: {code: errorCode(error, 'BOT_SETTINGS_FAILED'),
            message: userReason(error, '无法完成消息通道操作')}});
    }
}

function projectStatus(bot: HostedBot, settings: BotHostSettings) {
    const state = bot.view();
    const callback = state.platform === 'teams' && state.installationId && settings.teams ?
        new URL(callbackPath + state.installationId, settings.teams.origin).href : undefined;
    return {...state, callback};
}

async function viewBot(bot: HostedBot, settings: BotHostSettings, app: () => Promise<NestOSApplication>, url: URL) {
    const state = projectStatus(bot, settings);
    if (url.searchParams.get('catalog') !== '1') return state;
    const application = await app(), projects = await application.projects();
    const selected = url.searchParams.get('project') || state.preferences?.projectId || projects[0]?.id;
    const agents = selected && projects.some(project => project.id === selected) ? await application.agents(selected) : [];
    return {...state, projects, agents, selected};
}

const actions = ['configure', 'save', 'enable', 'disable', 'verify', 'confirm', 'unlink'] as const;
type Action = typeof actions[number];

function actionName(value: unknown): Action {
    if (!actions.includes(value as Action)) throw new ChannelError('BOT_ACTION_INVALID', '通道操作无效。');
    return value as Action;
}

function dispatch(bot: HostedBot, command: Action, input: Fields, id: string) {
    switch (command) {
        case 'enable': return bot.enable(true);
        case 'disable': return bot.enable(false);
        case 'unlink': return bot.unlink();
        case 'verify': return bot.verify();
        case 'confirm': return bot.confirm(field(input.challenge), field(input.candidate));
        case 'save': return bot.save(preferences(input));
        case 'configure': {
            const credentials = object(input.credentials);
            const fields = credentialFields[bot.view().platform];
            return bot.configure(Object.fromEntries(fields.map(key => [key, credentials[key]])), preferences(input), id);
        }
    }
}

const credentialFields = {slack: ['appToken', 'botToken'], discord: ['token'], telegram: ['token'], teams: ['tenantId', 'clientId', 'clientSecret']};

function preferences(input: Fields) {
    return {projectId: field(input.projectId), agentId: field(input.agentId), controls: false};
}

export function firstPlatform(settings: BotHostSettings, url: URL) {
    return url.searchParams.get('platform') || (!settings.wechat && settings.platforms[0]) || undefined;
}

export {platformNav};

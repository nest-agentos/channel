import {randomUUID} from 'node:crypto';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {audit, ChannelError, errorCode, userReason} from '../../core/diagnostics.ts';
import {HostedChannelUser, type HostedChannelOptions} from './host-user.ts';
import {createBotHost, firstPlatform, platformNav, type BotHostSettings} from './bot-host.ts';
import {field, html, json, readInput} from './host-response.ts';
import {settingsPage} from './settings-page.ts';

export function createChannelHost(verifyPin = false, settings?: BotHostSettings) {
    const bots = settings && settings.platforms.length ? createBotHost(settings) : undefined;
    const accounts = new Map<string, string>();
    const claim = (accountId: string, ownerId: string) => {
        const owner = accounts.get(accountId);
        if (owner && owner !== ownerId) throw new ChannelError('WECHAT_ACCOUNT_IN_USE', '此微信 Bot 已绑定到另一个 NestOS 用户。');
        accounts.set(accountId, ownerId);
    };
    const release = (accountId: string, ownerId: string) => {if (accounts.get(accountId) === ownerId) accounts.delete(accountId);};
    return {personalBots: 1, start: () => bots?.start(), close: () => bots?.close(), open(options: HostedChannelOptions) {
        const user = settings?.wechat === false ? undefined : new HostedChannelUser(options, claim, release);
        const personal = bots?.open(options);
        return {
            start: async () => {await Promise.all([user?.start(), personal?.start()]);},
            close: async () => {
                try {await personal?.close();} finally {await user?.close();}
            },
            handle: (request: IncomingMessage, response: ServerResponse) => {
                const url = new URL(request.url ?? '/', 'https://localhost');
                const platform = settings && firstPlatform(settings, url);
                if (platform && platform !== 'wechat' && personal) return personal.handle(platform, request, response, url);
                if (!user) return Promise.resolve(json(response, 404, {error: {message: '消息通道未启用。'}}));
                const navigation = bots ? (english: boolean) => platformNav(bots.enabled, 'wechat', true, english) : undefined;
                return route(user, options.ownerId, verifyPin, request, response, navigation);
            },
        };
    }};
}

async function route(user: HostedChannelUser, owner: string, verifyPin: boolean, request: IncomingMessage, response: ServerResponse, navigation?: (english: boolean) => string) {
    const id = randomUUID(), started = Date.now(), url = new URL(request.url ?? '/', 'https://localhost');
    let stage = 'read';
    try {
        if (request.method === 'GET' && url.pathname === '/api/channel') {
            const english = url.searchParams.get('lang') === 'en';
            return html(response, nonce => settingsPage(nonce, owner, english, navigation?.(english)));
        }
        if (request.method === 'GET' && url.pathname === '/api/channel/status')
            return json(response, 200, await user.view(url.searchParams.get('catalog') === '1', url.searchParams.get('project') ?? undefined));
        if (request.method !== 'POST' || url.pathname !== '/api/channel') return json(response, 405, {error: {message: '方法不可用。'}});
        if (request.headers['x-nestos-user'] !== owner) return json(response, 403, {error: {message: '证书身份已变化，请重新打开设置。'}});
        const input = await readInput(request);
        if (typeof input.command !== 'string' || !['begin', 'pin', 'save', 'cancel', 'unlink'].includes(input.command))
            throw new ChannelError('CHANNEL_COMMAND_INVALID', '通道操作无效。');
        stage = input.command;
        await dispatch(user, input, verifyPin);
        audit('settings.' + stage, id, started);
        json(response, 200, {ok: true});
    } catch (error) {
        audit('settings.' + stage, id, started, error);
        json(response, error instanceof ChannelError ? 400 : 500, {error: {code: errorCode(error, 'CHANNEL_SETTINGS_FAILED'),
            message: userReason(error, '无法完成微信通道操作')}});
    }
}

function dispatch(user: HostedChannelUser, input: Record<string, unknown>, verifyPin: boolean) {
    if (input.command === 'pin') return user.pin(field(input.attempt), field(input.pin));
    if (input.command === 'cancel') return user.cancel();
    if (input.command === 'unlink') return user.unlink();
    const preferences = {projectId: field(input.projectId), agentId: field(input.agentId), controls: input.controls === true};
    return input.command === 'begin' ? user.begin(preferences, verifyPin) : user.save(preferences);
}

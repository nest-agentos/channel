import {ChannelError} from '../../core/diagnostics.ts';
import type {ChannelIngress} from '../../core/types.ts';
import {credential, invalidIdentity, json, object, parts, platformError, request, string, type Fields, type Installation} from './protocol.ts';

interface SlackInstallation extends Installation {appId: string; workspace: string; botUser: string}
const slackFailure = (code: unknown) => {
    if (['invalid_auth', 'token_revoked', 'account_inactive', 'not_authed'].includes(String(code))) return platformError(401);
    if (['missing_scope', 'no_permission', 'channel_not_found'].includes(String(code))) return platformError(403);
    if (code === 'ratelimited') return platformError(429);
    return new ChannelError('SLACK_API_ERROR', 'Slack 拒绝请求，请检查 Socket Mode、安装状态和权限。');
};

export function slack(input: Fields, fetcher = fetch, openSocket = (url: string) => new WebSocket(url)) {
    const token = credential(input, 'botToken', /^xoxb-[\w-]{8,240}$/);
    const appToken = credential(input, 'appToken', /^xapp-[\w-]{8,240}$/);
    const api = async (method: string, body: Fields, signal: AbortSignal, auth = token) => {
        const headers = {Authorization: 'Bearer ' + auth};
        const get = method === 'bots.info';
        const init = get ? {headers} : method === 'apps.connections.open' ? {method: 'POST', headers} : json(body, headers);
        const url = 'https://slack.com/api/' + method + (get ? '?bot=' + encodeURIComponent(string(body.bot)) : '');
        const data = await request(url, init, signal, fetcher);
        if (data.ok !== true) throw slackFailure(data.error);
        return data;
    };
    return {
        async identify(_input: Fields, signal: AbortSignal): Promise<SlackInstallation> {
            const bot = await api('auth.test', {}, signal);
            const workspace = string(bot.team_id), botUser = string(bot.user_id);
            if (!workspace || !botUser || !bot.bot_id || bot.is_enterprise_install === true) throw invalidIdentity();
            const info = object((await api('bots.info', {bot: bot.bot_id}, signal)).bot);
            const appId = string(info.app_id);
            if (!appId) throw invalidIdentity();
            const endpoint = socketEndpoint(await api('apps.connections.open', {}, signal, appToken));
            await slackProbe(openSocket(endpoint), appId, signal);
            return {id: workspace + ':' + appId, label: string(bot.team) || workspace, appId, workspace, botUser};
        },
        async connect(bot: Installation, ingress: ChannelIngress, ready: () => void, signal: AbortSignal) {
            const endpoint = socketEndpoint(await api('apps.connections.open', {}, signal, appToken));
            await slackSocket(openSocket(endpoint), bot as SlackInstallation, ingress, ready, signal);
        },
        async send(context: string, text: string, id: string, signal: AbortSignal) {
            let providerId: string | undefined;
            for (const chunk of parts(text, 4000)) {
                const response = await api('chat.postMessage', {channel: context, text: chunk, mrkdwn: false, parse: 'none'}, signal);
                providerId = string(response.ts);
            }
            return {id, providerId};
        },
    };
}

function socketEndpoint(data: Fields) {
    const url = new URL(string(data.url));
    if (url.protocol !== 'wss:' || !/(^|\.)slack\.com$/.test(url.hostname)) throw invalidIdentity();
    return url.href;
}

async function slackProbe(socket: WebSocket, appId: string, signal: AbortSignal) {
    const active = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
    const unavailable = () => new ChannelError('SLACK_SOCKET_UNAVAILABLE', '无法建立 Slack Socket Mode 连接，请检查网络和应用配置。', true);
    try {
        await new Promise<void>((resolve, reject) => {
            if (active.aborted) return reject(unavailable());
            active.addEventListener('abort', () => reject(unavailable()), {once: true});
            socket.addEventListener('close', () => reject(unavailable()), {once: true});
            socket.addEventListener('error', () => reject(unavailable()), {once: true});
            socket.addEventListener('message', event => {
                try {
                    const data = object(JSON.parse(String(event.data)));
                    if (data.type !== 'hello') return;
                    if (object(data.connection_info).app_id === appId) resolve();
                    else reject(new ChannelError('SLACK_APP_MISMATCH', 'App-Level Token 与 Bot Token 必须属于同一个 Slack App。'));
                } catch {reject(unavailable());}
            });
        });
    } finally {socket.close();}
}

export async function slackSocket(socket: WebSocket, bot: SlackInstallation, ingress: ChannelIngress,
    ready: () => void, signal: AbortSignal) {
    const stop = new AbortController(), active = AbortSignal.any([stop.signal, signal]);
    let tail = Promise.resolve(), pending = 0, failure: unknown, authenticated = false;
    const timeout = setTimeout(() => stop.abort(), 15_000);
    const ended = new Promise<void>(resolve => active.addEventListener('abort', () => resolve(), {once: true}));
    socket.addEventListener('close', () => stop.abort(), {once: true});
    socket.addEventListener('error', () => stop.abort(), {once: true});
    socket.addEventListener('message', event => {
        if (active.aborted || typeof event.data !== 'string') return;
        if (pending >= 64) {stop.abort(); return;}
        pending++;
        tail = tail.then(async () => {
            if (active.aborted) return;
            const data = object(JSON.parse(event.data as string));
            if (data.type === 'hello') {
                if (object(data.connection_info).app_id !== bot.appId) throw invalidIdentity();
                clearTimeout(timeout); authenticated = true; ready(); return;
            }
            if (data.type === 'disconnect') {stop.abort(); return;}
            if (authenticated) await slackEnvelope(socket, bot, data, ingress, active);
        }).catch(error => {failure = error; stop.abort();}).finally(() => {pending--;});
    });
    try {if (!active.aborted) await ended;}
    finally {clearTimeout(timeout); socket.close(); await tail;}
    if (failure) throw failure;
    if (!signal.aborted) throw new ChannelError('SLACK_SOCKET_DISCONNECTED', 'Slack Socket Mode 已断开，正在重新连接。', true);
}

async function slackEnvelope(socket: WebSocket, bot: SlackInstallation, data: Fields, ingress: ChannelIngress, signal: AbortSignal) {
    const message = slackMessage(bot, object(data.payload));
    if (data.type === 'events_api' && message) await ingress.receive(message, signal);
    if (!signal.aborted && data.envelope_id) socket.send(JSON.stringify({envelope_id: data.envelope_id}));
}

export function slackMessage(bot: SlackInstallation, payload: Fields) {
    const event = object(payload.event), senderId = string(event.user), conversationId = string(event.channel), text = string(event.text);
    if (payload.type !== 'event_callback' || payload.api_app_id !== bot.appId || payload.team_id !== bot.workspace) return;
    if (!Array.isArray(payload.authorizations) || !payload.authorizations.some(entry => {
        const auth = object(entry);
        return auth.is_bot === true && auth.team_id === bot.workspace && auth.user_id === bot.botUser;
    })) return;
    if (event.type !== 'message' || event.channel_type !== 'im' || event.subtype || event.bot_id || event.app_id) return;
    if (!senderId || senderId === bot.botUser || !/^D[A-Z0-9]+$/.test(conversationId) || !text.trim() || !payload.event_id) return;
    return {id: String(payload.event_id), accountId: bot.id, conversationId, senderId, text, replyContext: conversationId, sentAt: Number(event.ts) * 1000};
}

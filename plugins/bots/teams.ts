import {randomUUID} from 'node:crypto';
import {App, type HttpRouteHandler} from '@microsoft/teams.apps';
import {audit, ChannelError} from '../../core/diagnostics.ts';
import type {ChannelIngress} from '../../core/types.ts';
import {credential, invalidIdentity, json, object, parts, request, string, type Fields, type Installation} from './protocol.ts';

import {teamsServiceUrl, type TeamsCallbacks} from './teams-callbacks.ts';

const entraId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const silent = () => {};
const logger = {debug: silent, info: silent, warn: silent, error: silent, trace: silent, log: silent, child: () => logger};

export function teams(input: Fields, callbacks: TeamsCallbacks, allowedTenants: readonly string[], fetcher = fetch) {
    const clientId = credential(input, 'clientId', entraId).toLowerCase();
    const tenantId = credential(input, 'tenantId', entraId).toLowerCase();
    const secret = credential(input, 'clientSecret', /^[\x21-\x7e]{8,256}$/);
    if (!allowedTenants.includes(tenantId)) throw new ChannelError('TEAMS_TENANT_DENIED', '该 Entra 租户未获宿主授权。');
    let savedToken: {value: string; until: number} | undefined;
    const token = async (signal: AbortSignal) => {
        if (savedToken && savedToken.until > Date.now()) return savedToken.value;
        const body = new URLSearchParams({client_id: clientId, client_secret: secret, grant_type: 'client_credentials',
            scope: 'https://api.botframework.com/.default'});
        const result = await request('https://login.microsoftonline.com/' + tenantId + '/oauth2/v2.0/token', {method: 'POST', body}, signal, fetcher)
            .catch(error => {
                if (error instanceof ChannelError && error.code === 'BOT_PLATFORM_ERROR' && !error.retryable)
                    throw new ChannelError('TEAMS_ENTRA_CREDENTIAL_REJECTED', 'Entra 拒绝凭据，请检查租户、应用 ID 和客户端密钥。');
                throw error;
            });
        const value = string(result.access_token);
        if (!value || !Number.isFinite(result.expires_in)) throw invalidIdentity();
        savedToken = {value, until: Date.now() + Math.max(0, Number(result.expires_in) - 60) * 1000};
        return value;
    };
    return {
        async identify(_input: Fields, signal: AbortSignal) {
            await token(signal);
            return {id: clientId, label: clientId};
        },
        connect: (bot: Installation, ingress: ChannelIngress, ready: () => void, signal: AbortSignal) =>
            teamsReceiver({clientId, tenantId, clientSecret: secret}, bot, callbacks, ingress, ready, signal),
        async send(context: string, text: string, id: string, signal: AbortSignal) {
            const {service, conversation, recipient, sender} = object(JSON.parse(context));
            const base = teamsServiceUrl(service);
            if (!base || !conversation || !recipient || !sender) throw invalidIdentity();
            const authorization = 'Bearer ' + await token(signal);
            const url = base.replace(/\/$/, '') + '/v3/conversations/' + encodeURIComponent(String(conversation)) + '/activities';
            let providerId: string | undefined;
            for (const chunk of parts(text, 3500)) {
                const result = await request(url, json({type: 'message', text: chunk, textFormat: 'plain',
                    from: {id: recipient}, recipient: {id: sender}, conversation: {id: conversation}}, {Authorization: authorization}), signal, fetcher);
                providerId = string(result.id);
            }
            return {id, providerId};
        },
    };
}

async function teamsReceiver(credentials: {clientId: string; tenantId: string; clientSecret: string}, bot: Installation,
    callbacks: TeamsCallbacks, ingress: ChannelIngress, ready: () => void, signal: AbortSignal) {
    let handler: HttpRouteHandler | undefined;
    let active = 0;
    const app = new App({...credentials, dangerouslyAllowUnauthenticatedRequests: false, logger,
        httpServerAdapter: {registerRoute: (_method, _path, callback) => {handler = callback;}}});
    app.on('message', async ({activity}) => {
        if (signal.aborted) return;
        const body = object(activity), started = Date.now();
        const message = teamsMessage(bot, credentials.tenantId, body);
        if (message) await ingress.receive(message, signal);
        else {
            const code = teamsTenantAllowed(body, credentials.tenantId) ? 'TEAMS_DIRECT_TEXT_REQUIRED' : 'TEAMS_TENANT_DENIED';
            audit('teams.inbound', randomUUID(), started, true, code);
        }
    });
    await app.initialize();
    if (!handler) throw new ChannelError('TEAMS_SDK_ROUTE_MISSING', 'Teams SDK 未注册回调。');
    signal.throwIfAborted();
    const process = handler, pending = new Set<Promise<unknown>>();
    const unregister = callbacks.register(bot.id, request => {
        if (signal.aborted || active >= 8) return Promise.resolve({status: 503});
        active++;
        const handling = process(request).finally(() => {active--; pending.delete(handling);});
        pending.add(handling);
        return handling;
    });
    try {
        ready();
        if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), {once: true}));
    } finally {unregister(); await Promise.allSettled(pending);}
}

export function teamsMessage(bot: Installation, tenantId: string, activity: Fields) {
    const chat = object(activity.conversation), participant = object(activity.from), recipient = string(object(activity.recipient).id);
    const sender = string(participant.id), aadId = string(participant.aadObjectId).toLowerCase();
    const service = teamsServiceUrl(activity.serviceUrl), text = string(activity.text), conversation = string(chat.id);
    if (activity.type !== 'message' || activity.channelId !== 'msteams' || chat.conversationType !== 'personal' || chat.isGroup === true) return;
    if (!teamsTenantAllowed(activity, tenantId)) return;
    if (!entraId.test(aadId) || participant.role === 'bot' || !sender || sender === recipient || recipient !== '28:' + bot.id) return;
    if (!service || !text.trim() || !conversation || !activity.id) return;
    return {accountId: bot.id, conversationId: conversation, senderId: tenantId + ':' + aadId, id: String(activity.id), text,
        replyContext: JSON.stringify({service, conversation, recipient, sender}), sentAt: Date.parse(string(activity.timestamp)),
        senderName: string(participant.name)};
}

function teamsTenantAllowed(activity: Fields, tenantId: string) {
    const conversation = string(object(activity.conversation).tenantId).toLowerCase();
    const channel = string(object(object(activity.channelData).tenant).id).toLowerCase();
    return (conversation || channel) === tenantId && (!channel || channel === tenantId);
}

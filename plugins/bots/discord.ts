import {ChannelType, Client, Events, GatewayIntentBits, Partials, type Message} from 'discord.js';
import {ChannelError} from '../../core/diagnostics.ts';
import type {ChannelIngress} from '../../core/types.ts';
import {credential, invalidIdentity, json, parts, request, string, type Fields, type Installation} from './protocol.ts';

export function discord(input: Fields, fetcher = fetch, createClient = () => new Client({
    intents: [GatewayIntentBits.DirectMessages], partials: [Partials.Channel],
})) {
    const token = credential(input, 'token', /^[\w-]+\.[\w-]+\.[\w-]{8,200}$/);
    const api = (path: string, init: RequestInit, signal: AbortSignal) => request('https://discord.com/api/v10' + path,
        {...init, headers: {...init.headers, Authorization: 'Bot ' + token}}, signal, fetcher);
    return {
        async identify(_input: Fields, signal: AbortSignal) {
            const bot = await api('/users/@me', {}, signal);
            if (bot.bot !== true || !/^\d{16,22}$/.test(string(bot.id))) throw invalidIdentity();
            return {id: string(bot.id), label: string(bot.username) || string(bot.id)};
        },
        connect: (bot: Installation, ingress: ChannelIngress, ready: () => void, signal: AbortSignal, reconnecting: () => void) =>
            discordGateway(createClient(), token, bot, ingress, ready, signal, reconnecting),
        async send(context: string, text: string, id: string, signal: AbortSignal) {
            let providerId: string | undefined, index = 0;
            for (const chunk of parts(text, 2000)) {
                const body = {content: chunk, allowed_mentions: {parse: []}, nonce: id.replaceAll('-', '').slice(0, 19) + index++, enforce_nonce: true};
                const result = await api('/channels/' + encodeURIComponent(context) + '/messages', json(body), signal);
                providerId = string(result.id);
            }
            return {id, providerId};
        },
    };
}

async function discordGateway(client: Client, token: string, bot: Installation, ingress: ChannelIngress,
    ready: () => void, signal: AbortSignal, reconnecting: () => void) {
    const stop = new AbortController(), active = AbortSignal.any([stop.signal, signal]);
    let tail = Promise.resolve(), pending = 0, failure: unknown;
    const fail = (error: unknown) => {failure = error; stop.abort();};
    const timeout = setTimeout(() => fail(connectionError()), 20_000);
    const ended = new Promise<void>(resolve => active.addEventListener('abort', () => resolve(), {once: true}));
    client.once(Events.ClientReady, current => {
        if (current.user.id !== bot.id) return fail(invalidIdentity());
        clearTimeout(timeout); ready();
    });
    client.on(Events.ShardResume, ready);
    client.on(Events.ShardReady, () => {if (client.user?.id === bot.id) ready();});
    client.on(Events.ShardReconnecting, reconnecting);
    client.on(Events.ShardError, reconnecting);
    client.on(Events.ShardDisconnect, event => fail(event.code === 4004 ? credentialError() : connectionError()));
    client.on(Events.Error, () => fail(connectionError()));
    client.on(Events.MessageCreate, message => {
        const inbound = discordMessage(bot, message);
        if (!inbound || active.aborted) return;
        if (pending >= 64) return fail(connectionError());
        pending++;
        tail = tail.then(() => active.aborted ? undefined : ingress.receive(inbound, active)).catch(fail).finally(() => {pending--;});
    });
    if (!active.aborted) void client.login(token).catch(error => fail(error?.code === 'TokenInvalid' ? credentialError() : connectionError()));
    try {if (!active.aborted) await ended;}
    finally {clearTimeout(timeout); await client.destroy(); await tail;}
    if (failure && !signal.aborted) throw failure;
}

const connectionError = () => new ChannelError('DISCORD_GATEWAY_DISCONNECTED', 'Discord Gateway 已断开，正在重新连接。', true);
const credentialError = () => new ChannelError('BOT_CREDENTIAL_REJECTED', 'Discord 拒绝 Bot Token，请更新凭据。');

export function discordMessage(bot: Installation, message: Pick<Message, 'id' | 'channelId' | 'channel' | 'guildId' | 'author' | 'content' | 'webhookId' | 'system' | 'createdTimestamp'>) {
    if (message.guildId || message.channel.type !== ChannelType.DM || message.author.bot || message.author.system || message.system || message.webhookId) return;
    if (message.author.id === bot.id || !message.content.trim()) return;
    return {id: message.id, accountId: bot.id, conversationId: message.channelId, senderId: message.author.id,
        text: message.content, replyContext: message.channelId, sentAt: message.createdTimestamp, senderName: message.author.username};
}

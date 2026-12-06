import {ChannelError} from '../../core/diagnostics.ts';
import type {ChannelIngress} from '../../core/types.ts';
import {credential, invalidIdentity, json, object, parts, platformError, request, string, type Fields, type Installation} from './protocol.ts';

export function telegram(input: Fields, fetcher = fetch) {
    const token = credential(input, 'token', /^\d{1,22}:[\w-]{15,180}$/);
    const api = async (method: string, body: Fields, signal: AbortSignal) => {
        const data = await request('https://api.telegram.org/bot' + token + '/' + method, json(body), signal, fetcher);
        if (data.ok !== true) throw platformError(Number(data.error_code));
        return data.result;
    };
    return {
        async identify(_input: Fields, signal: AbortSignal) {
            const bot = object(await api('getMe', {}, signal)), username = string(bot.username);
            if (bot.is_bot !== true || !Number.isSafeInteger(bot.id) || !/^\w{5,32}$/.test(username)) throw invalidIdentity();
            const webhook = object(await api('getWebhookInfo', {}, signal));
            if (webhook.url) throw new ChannelError('BOT_RECEIVER_CONFLICT', '请先删除此 Telegram Bot 的 Webhook。');
            return {id: String(bot.id), label: '@' + username, username};
        },
        async connect(bot: Installation, ingress: ChannelIngress, ready: () => void, signal: AbortSignal) {
            let announced = false;
            while (!signal.aborted) {
                const data = await api('getUpdates', {offset: Number(ingress.cursor()) || 0, timeout: 25, allowed_updates: ['message']}, signal);
                if (!Array.isArray(data)) throw new ChannelError('BOT_PROTOCOL_INVALID', 'Telegram 返回了无效的更新列表。', true);
                if (!announced) {announced = true; ready();}
                for (const item of data) {
                    signal.throwIfAborted();
                    const update = object(item), offset = Number(update.update_id);
                    if (!Number.isSafeInteger(offset) || offset < (Number(ingress.cursor()) || 0)) continue;
                    const message = telegramMessage(bot, update);
                    if (message) await ingress.receive(message, signal);
                    ingress.checkpoint(String(offset + 1));
                }
            }
        },
        async send(context: string, text: string, id: string, signal: AbortSignal) {
            let providerId: string | undefined;
            for (const chunk of parts(text, 4096)) {
                const result = object(await api('sendMessage', {chat_id: context, text: chunk}, signal));
                providerId = String(result.message_id);
            }
            return {id, providerId};
        },
    };
}

export function telegramMessage(bot: Installation, update: Fields) {
    const message = object(update.message), chat = object(message.chat), from = object(message.from), text = string(message.text);
    if (chat.type !== 'private' || from.is_bot !== false || !Number.isSafeInteger(from.id) || chat.id !== from.id || !text.trim()) return;
    const address = String(from.id);
    const username = string(from.username);
    const senderName = username ? '@' + username : [string(from.first_name), string(from.last_name)].filter(Boolean).join(' ');
    return {id: String(update.update_id), accountId: bot.id, conversationId: address, senderId: address, text, replyContext: address,
        sentAt: Number(message.date) * 1000, senderName};
}

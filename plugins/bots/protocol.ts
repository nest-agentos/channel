import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {audit, ChannelError} from '../../core/diagnostics.ts';
import type {ChannelAdapter, ChannelHealth, ChannelIngress, DeliveryReceipt} from '../../core/types.ts';

export const platforms = ['slack', 'discord', 'telegram', 'teams'] as const;
export type Platform = typeof platforms[number];
export type Fields = Record<string, unknown>;
export interface Installation {id: string; label: string; username?: string}
export interface BotProtocol {
    identify(input: Fields, signal: AbortSignal): Promise<Installation>;
    connect(installation: Installation, ingress: ChannelIngress, ready: () => void, signal: AbortSignal, reconnecting: () => void): Promise<void>;
    send(context: string, text: string, id: string, signal: AbortSignal): Promise<DeliveryReceipt>;
}

export const object = (value: unknown): Fields => value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
export const string = (value: unknown) => typeof value === 'string' ? value : '';
export const credential = (input: Fields, name: string, valid: RegExp) => {
    const value = string(input[name]).trim();
    if (!valid.test(value)) throw new ChannelError('BOT_CREDENTIAL_FORMAT', '请检查凭据字段 ' + name + ' 的格式。');
    return value;
};
export const invalidIdentity = () => new ChannelError('BOT_IDENTITY_INVALID', '平台未返回有效的 Bot 安装身份。');

export async function request(url: string, init: RequestInit, signal: AbortSignal, fetcher = fetch): Promise<Fields> {
    const timeout = AbortSignal.any([AbortSignal.timeout(40_000), signal]);
    try {
        const response = await fetcher(url, {...init, redirect: 'error', signal: timeout});
        if (!response.ok) throw platformError(response.status);
        return object(await response.json());
    } catch (error) {
        signal.throwIfAborted();
        if (error instanceof ChannelError) throw error;
        throw new ChannelError('BOT_NETWORK', '无法连接平台，请检查网络后重试。', true);
    }
}

export function platformError(status: number) {
    if (status === 401) return new ChannelError('BOT_CREDENTIAL_REJECTED', '平台拒绝凭据，请更新 Bot 凭据。');
    if (status === 403) return new ChannelError('BOT_PERMISSION_DENIED', '平台拒绝权限，请检查 Bot 安装范围及权限。');
    if (status === 409) return new ChannelError('BOT_RECEIVER_CONFLICT', '平台已有接收端，请关闭其他轮询实例或 Webhook。');
    if (status === 429) return new ChannelError('BOT_RATE_LIMIT', '平台限流，通道将自动重试。', true);
    return new ChannelError('BOT_PLATFORM_ERROR', '平台请求失败（HTTP ' + status + '）。', status >= 500);
}

export function json(body: unknown, headers: Record<string, string> = {}): RequestInit {
    return {method: 'POST', headers: {'Content-Type': 'application/json', ...headers}, body: JSON.stringify(body)};
}

export function parts(text: string, size: number) {
    const chunks: string[] = [];
    let current = '';
    for (const char of text) {
        if (current.length + char.length > size) {chunks.push(current); current = '';}
        current += char;
    }
    if (current) chunks.push(current);
    return chunks;
}

export class BotAdapter implements ChannelAdapter {
    readonly capabilities = {directMessage: true, groupMessage: false, text: true, push: 'context'} as const;
    deliveryError?: string;
    private state: ChannelHealth = {status: 'stopped'};
    constructor(readonly id: Platform, private readonly protocol: BotProtocol, private readonly installation: Installation,
        private readonly ingress: ChannelIngress, private readonly authorizeSend: () => Promise<void>,
        private readonly operationId: string = randomUUID()) {}

    health() {return this.state;}

    async run(signal: AbortSignal) {
        let retry = 1000;
        try {
            while (!signal.aborted) {
                await this.connect(signal, () => {retry = 1000;});
                if (this.state.status === 'reauthenticate') return;
                await delay(retry, undefined, {signal});
                retry = Math.min(retry * 2, 30_000);
            }
        } catch (error) {if (!signal.aborted) throw error;}
        finally {if (signal.aborted) this.state = {status: 'stopped'};}
    }

    private async connect(signal: AbortSignal, reset: () => void) {
        const started = Date.now();
        try {
            await this.protocol.connect(this.installation, this.ingress, () => {
                reset(); this.state = {status: 'polling'}; audit(this.id + '.connected', this.operationId, started);
            }, signal, () => {this.state = {status: 'degraded', code: 'BOT_CONNECTION_LOST'};});
        } catch (error) {
            if (signal.aborted) return;
            const code = error instanceof ChannelError ? error.code : 'BOT_CONNECTION_LOST';
            this.state = {status: error instanceof ChannelError && !error.retryable ? 'reauthenticate' : 'degraded', code};
            audit(this.id + '.connection', this.operationId, started, error, code);
        }
    }

    async send(_address: unknown, text: string, context: string, id: string, signal: AbortSignal) {
        signal.throwIfAborted();
        await this.authorizeSend();
        signal.throwIfAborted();
        try {
            const receipt = await this.protocol.send(context, text, id, signal);
            this.deliveryError = undefined;
            return receipt;
        } catch (error) {
            if (!signal.aborted) this.deliveryError = error instanceof ChannelError ? error.code : 'BOT_SEND_FAILED';
            throw error;
        }
    }
}

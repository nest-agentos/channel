import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {ChannelGateway} from '../../core/gateway.ts';
import {audit, ChannelError, userReason} from '../../core/diagnostics.ts';
import type {ChannelStore} from '../../core/store.ts';
import type {Address, InboundMessage, Scope} from '../../core/types.ts';
import type {ChannelApplication} from '../../core/application.ts';
import {BotAdapter, type BotProtocol, type Fields, type Installation, type Platform} from '../bots/protocol.ts';
import {openChannelStore, type HostedChannelOptions, type Preferences} from './host-user.ts';
import type {BotOwnership} from './bot-ownership.ts';

const TARGET = 'nestos-personal-bot';
const pairingPattern = /^\/(?:pair|start) ([\w-]{24})$/;
interface Challenge {digest: string; id: string; expires: number; candidate?: {id: string; address: Address; senderName?: string}}
interface BotSettings {
    installation: Installation;
    sealed: Fields;
    enabled: boolean;
    preferences: Preferences;
    challenge?: Challenge;
    resumeBoundary?: number;
    revoked?: boolean;
    senderName?: string;
}

export class HostedBot {
    private store?: ChannelStore;
    private active?: {stop: AbortController; adapter: BotAdapter; finished: Promise<void>};
    private tail: Promise<unknown> = Promise.resolve();
    private inbound: Promise<unknown> = Promise.resolve();
    private ended = new AbortController();
    private failure?: string;
    private readonly stateName: string;

    constructor(private readonly options: HostedChannelOptions, private readonly app: () => Promise<ChannelApplication>,
        private readonly platform: Platform, private readonly ownership: BotOwnership,
        private readonly protocol: (input: Fields) => BotProtocol | Promise<BotProtocol>) {this.stateName = 'state-' + platform;}

    start() {
        if (!existsSync(join(this.options.directory, this.stateName, 'channel.sqlite'))) return Promise.resolve();
        return this.serial(async () => {
            const store = await this.storage();
            const configured = this.resumeAuthorization(store);
            this.reconcile(configured);
            if (configured) await this.run(store, configured);
        }).catch(error => {
            this.failure = userReason(error, '无法恢复通道');
            audit(this.platform + '.restore', randomUUID(), Date.now(), error);
        });
    }

    view() {
        const configured = this.store?.get<BotSettings>('bot'), health = this.active?.adapter.health();
        const challenge = configured?.challenge;
        return {platform: this.platform, bot: configured?.installation.label, installationId: configured?.installation.id,
            enabled: configured?.enabled ?? false, bound: Boolean(this.store?.binding),
            sender: this.store?.binding?.address.senderId, senderName: configured?.senderName, preferences: configured?.preferences,
            ...(challenge && {verification: {id: challenge.id, expires: challenge.expires, candidate: challenge.candidate && {
                id: challenge.candidate.id, sender: challenge.candidate.address.senderId, senderName: challenge.candidate.senderName}}}),
            status: health?.status ?? 'stopped', code: health?.code ?? this.active?.adapter.deliveryError, failure: this.failure};
    }

    configure(input: Fields, preferences: Preferences, operationId: string) {
        return this.serial(async () => {
            const store = await this.storage(), previous = store.get<BotSettings>('bot');
            await this.validate(preferences);
            const started = Date.now();
            const installation = await Promise.resolve().then(() => this.protocol(input)).then(protocol => protocol.identify(input, this.ended.signal)).catch(error => {
                audit(this.platform + '.credentials', operationId, started, error); throw error;
            });
            audit(this.platform + '.credentials', operationId, started);
            if (previous && previous.installation.id !== installation.id)
                throw new ChannelError('BOT_INSTALLATION_CHANGED', '更换 Bot 前请先解除旧绑定。');
            await this.requireAuthorized();
            this.ownership.claim(this.platform, ownershipKey(this.platform, installation), this.options.ownerId);
            const configured = {...previous, installation, sealed: input, enabled: previous?.enabled ?? true, preferences, challenge: undefined};
            try {await this.replace(store, configured, operationId);}
            catch (error) {this.reconcile(store.get<BotSettings>('bot')); throw error;}
            this.reconcile(configured);
        });
    }

    save(preferences: Preferences) {
        return this.serial(async () => {
            const [store, configured] = this.requireConfig();
            await this.validate(preferences);
            await this.replace(store, {...configured, preferences});
        });
    }

    enable(enabled: boolean) {
        return this.serial(async () => {
            const [store, configured] = this.requireConfig();
            if (configured.enabled === enabled) return;
            await this.replace(store, {...configured, enabled, challenge: undefined,
                resumeBoundary: enabled ? nextSecond() : configured.resumeBoundary});
        });
    }

    verify() {
        return this.serial(async () => {
            const [store, configured] = this.requireConfig();
            if (!configured.enabled || store.binding) throw new ChannelError('BOT_VERIFICATION_UNAVAILABLE', '请启用未绑定的 Bot，再验证账号。');
            const code = randomBytes(18).toString('base64url');
            const challenge = {digest: digest(code), expires: Date.now() + 300_000, id: randomUUID()};
            store.put('bot', {...configured, challenge});
            const username = this.platform === 'telegram' && configured.installation.username;
            return {command: '/pair ' + code, link: username ? 'https://t.me/' + username + '?start=' + code : undefined};
        });
    }

    confirm(challengeId: string, candidateId: string) {
        return this.serial(async () => {
            const [store, configured] = this.requireConfig(), challenge = configured.challenge;
            if (!configured.enabled || store.binding || !challenge?.candidate || challenge.id !== challengeId
                || challenge.expires <= Date.now() || challenge.candidate.id !== candidateId)
                throw new ChannelError('BOT_VERIFICATION_STALE', '账号验证已过期或已使用，请重新生成验证码。');
            await this.validate(configured.preferences);
            await this.requireAuthorized();
            if (challenge.expires <= Date.now() || store.get<BotSettings>('bot')?.challenge?.id !== challengeId)
                throw new ChannelError('BOT_VERIFICATION_STALE', '账号验证已过期，请重新生成验证码。');
            const {address, senderName} = challenge.candidate;
            store.transaction(() => {
                store.put('bot', {...configured, challenge: undefined, senderName});
                store.put('target', TARGET);
                store.binding = {ownerId: this.options.ownerId, address, ...configured.preferences};
            });
        });
    }

    unlink() {
        return this.serial(async () => {
            await this.stop();
            await this.requireAuthorized();
            const store = await this.storage();
            store.unlink();
            this.reconcile(undefined);
            this.failure = undefined;
        });
    }

    async close() {
        this.ended.abort();
        try {
            await this.tail;
            await this.stop();
            if (this.store && !await this.options.authorized()) this.revoke(this.store);
        } finally {this.store?.close();}
    }

    private revoke(store: ChannelStore) {
        const configured = store.get<BotSettings>('bot');
        if (!configured) return;
        store.transaction(() => {
            store.put('bot', {...configured, revoked: true, challenge: undefined});
            store.discardPending();
        });
    }

    private resumeAuthorization(store: ChannelStore) {
        const configured = store.get<BotSettings>('bot');
        if (!configured?.revoked) return configured;
        const resumed = {...configured, revoked: undefined, resumeBoundary: nextSecond()};
        store.put('bot', resumed);
        return resumed;
    }

    private reconcile(configured: BotSettings | undefined) {
        if (configured) {
            this.ownership.claim(this.platform, ownershipKey(this.platform, configured.installation), this.options.ownerId);
            this.ownership.retain(this.platform, ownershipKey(this.platform, configured.installation), this.options.ownerId);
        } else this.ownership.release(this.platform, this.options.ownerId);
    }

    private async replace(store: ChannelStore, configured: BotSettings, operationId?: string) {
        await this.stop();
        await this.requireAuthorized();
        try {this.persist(store, configured);}
        catch (error) {
            const previous = store.get<BotSettings>('bot');
            if (previous) await this.startConfigured(store, previous, operationId);
            throw error;
        }
        await this.startConfigured(store, configured, operationId);
    }

    private persist(store: ChannelStore, configured: BotSettings) {
        const binding = store.binding, {preferences} = configured;
        const changed = binding && (binding.projectId !== preferences.projectId || binding.agentId !== preferences.agentId);
        store.transaction(() => {
            store.put('bot', configured);
            if (!configured.enabled || changed) store.discardPending();
            if (binding) {
                store.binding = {...binding, ...preferences, ...(changed ? {sessionId: undefined, branch: undefined} : {})};
                if (changed) store.put('sessionChoices', null);
            }
        });
    }

    private async startConfigured(store: ChannelStore, configured: BotSettings, operationId?: string) {
        this.failure = undefined;
        const started = Date.now();
        try {await this.run(store, configured, operationId);}
        catch (error) {
            this.failure = userReason(error, '通道启动失败');
            audit(this.platform + '.receiver.start', operationId ?? randomUUID(), started, error);
        }
    }

    private async run(store: ChannelStore, configured: BotSettings, operationId?: string) {
        if (!configured.enabled || this.active || this.ended.signal.aborted || !await this.options.authorized()) return;
        const [app, protocol] = await Promise.all([this.app(), this.protocol(configured.sealed)]);
        this.ended.signal.throwIfAborted();
        const stop = new AbortController(), signal = stop.signal;
        const {preferences, installation} = configured;
        const scope: Scope = {ownerId: this.options.ownerId, target: TARGET, controls: false,
            projects: [preferences.projectId], agents: [preferences.agentId]};
        const authorize = async () => {await this.requireAuthorized(); await this.validate(preferences);};
        const gateway = new ChannelGateway(store, app, scope, () => adapter);
        const adapter: BotAdapter = new BotAdapter(this.platform, protocol, installation, {
            cursor: () => gateway.cursor(), checkpoint: cursor => gateway.checkpoint(cursor),
            receive: (message, connection) => this.receive(store, message, gateway, authorize, AbortSignal.any([connection, signal])),
        }, authorize, operationId);
        const watch = gateway.watch(signal, () => !!store.binding);
        this.failure = undefined;
        const finished = adapter.run(signal).catch(error => {
            this.failure = userReason(error, '通道已停止');
            audit(this.platform + '.receiver', randomUUID(), Date.now(), error);
        }).finally(async () => {stop.abort(); await watch;});
        this.active = {stop, adapter, finished};
    }

    private receive(store: ChannelStore, message: InboundMessage, gateway: ChannelGateway, authorize: () => Promise<void>, signal: AbortSignal) {
        const operation = this.inbound.then(async () => {
            if (signal.aborted) return;
            const id = gateway.operationId(message), started = Date.now();
            try {
                const configured = store.get<BotSettings>('bot');
                if (!configured?.enabled || configured.installation.id !== message.accountId) return;
                if (!await this.allowedInbound(configured, store, message, authorize, id, started)) return;
                if (!signal.aborted) await gateway.receive(message, signal);
            } catch (error) {
                audit(this.platform + '.inbound', id, started, error);
                if (!(error instanceof ChannelError) && !signal.aborted) throw error;
            }
        });
        this.inbound = operation.catch(() => {});
        return operation;
    }

    private async allowedInbound(configured: BotSettings, store: ChannelStore, message: InboundMessage,
        authorize: () => Promise<void>, id: string, started: number) {
        const attempt = message.text?.match(pairingPattern);
        const bound = store.binding?.address;
        if (!attempt && (!bound || bound.senderId !== message.senderId || bound.conversationId !== message.conversationId)) {
            audit(this.platform + '.inbound', id, started, true, 'BOT_SENDER_DENIED');
            return false;
        }
        if (!attempt && configured.resumeBoundary && !(Number(message.sentAt) >= configured.resumeBoundary)) {
            audit(this.platform + '.inbound', id, started, true, 'BOT_INBOUND_BEFORE_RESUME');
            return false;
        }
        await authorize();
        if (attempt) {
            const accepted = !bound && this.verifySender(store, message, attempt[1]);
            audit(this.platform + '.verification', id, started, !accepted, accepted ? undefined : 'BOT_VERIFICATION_REJECTED');
        }
        return !attempt;
    }

    private verifySender(store: ChannelStore, {accountId, conversationId, senderId, senderName}: InboundMessage, code: string) {
        const current = store.get<BotSettings>('bot'), challenge = current?.challenge;
        if (!current || !challenge || challenge.candidate || challenge.expires <= Date.now() || challenge.digest !== digest(code)) return false;
        store.put('bot', {...current, challenge: {...challenge, digest: '', candidate: {id: randomUUID(), address: {accountId, conversationId, senderId}, senderName: senderName?.slice(0, 128)}}});
        return true;
    }

    private async validate(preferences: Preferences) {
        const app = await this.app();
        const agents = await app.agents(preferences.projectId);
        if (!agents.some(agent => agent.id === preferences.agentId))
            throw new ChannelError('BOT_ROUTE_DENIED', '所选项目或 Agent 不可用，请在设置中重新选择。');
    }

    private async stop() {
        const active = this.active;
        this.active = undefined;
        active?.stop.abort();
        await active?.finished;
        await this.inbound;
    }

    private async storage() {
        return this.store ??= await openChannelStore(this.options.directory, this.stateName);
    }

    private requireConfig(): [ChannelStore, BotSettings] {
        const store = this.store, settings = store?.get<BotSettings>('bot');
        if (!store || !settings) throw new ChannelError('BOT_NOT_CONFIGURED', '请先配置 Bot 凭据。');
        return [store, settings];
    }

    private async requireAuthorized() {
        this.ended.signal.throwIfAborted();
        if (!await this.options.authorized())
            throw new ChannelError('CHANNEL_OWNER_REVOKED', 'NestOS 用户的通道授权已撤销。');
        this.ended.signal.throwIfAborted();
    }

    private serial<T>(action: () => Promise<T>): Promise<T> {
        const result = this.tail.then(() => {this.ended.signal.throwIfAborted(); return action();});
        this.tail = result.catch(() => {});
        return result;
    }
}

const digest = (value: string) => createHash('sha256').update(value).digest('base64url');

// Slack distributes app events across all app-level connections, including other workspace installations.
const ownershipKey = (platform: Platform, installation: Installation) =>
    platform === 'slack' ? installation.id.split(':', 2)[1] : installation.id;

// Telegram timestamps have second precision. Drop the partial second in which a receiver is re-enabled.
const nextSecond = () => Math.ceil(Date.now() / 1000) * 1000;

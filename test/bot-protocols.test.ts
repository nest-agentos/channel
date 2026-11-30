import assert from 'node:assert/strict';
import {generateKeyPairSync, sign} from 'node:crypto';
import https from 'node:https';
import {EventEmitter} from 'node:events';
import {test, type TestContext} from 'node:test';
import {Readable} from 'node:stream';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {ChannelType, Events, type Client} from 'discord.js';
import type {InboundMessage} from '../core/types.ts';
import {discord} from '../plugins/bots/discord.ts';
import {BotAdapter} from '../plugins/bots/protocol.ts';
import {slack} from '../plugins/bots/slack.ts';
import {telegram} from '../plugins/bots/telegram.ts';
import {teams, teamsMessage} from '../plugins/bots/teams.ts';
import {TeamsCallbacks} from '../plugins/bots/teams-callbacks.ts';

const empty = new AbortController().signal;
const telegramToken = '123:abcdefghijklmnop';
const discordToken = 'test.token.abcdefghijklmnop';
const tenant = '11111111-1111-1111-1111-111111111111';
const appId = '22222222-2222-2222-2222-222222222222';
const person = '33333333-3333-3333-3333-333333333333';

function ingress(consume?: (message: InboundMessage) => void) {
    let cursor = '';
    const received: InboundMessage[] = [];
    return {received, cursor: () => cursor, checkpoint: (value: string) => {cursor = value;},
        async receive(message: InboundMessage) {received.push(message); consume?.(message);}};
}

test('Telegram identifies the Bot, rejects webhooks, and resumes long polling from the durable offset', async () => {
    const offsets: number[] = [], sends: unknown[] = [], controller = new AbortController();
    let recovered: () => void = () => {};
    const retried = new Promise<void>(resolve => {recovered = resolve;});
    const protocol = telegram({token: telegramToken}, async (input, init) => {
        const body = JSON.parse(String(init?.body));
        if (String(input).endsWith('/getMe')) return Response.json({ok: true, result: {id: 123, username: 'fixture_bot', is_bot: true}});
        if (String(input).endsWith('/getWebhookInfo')) return Response.json({ok: true, result: {url: ''}});
        if (String(input).endsWith('/sendMessage')) {sends.push(body); return Response.json({ok: true, result: {message_id: 77}});}
        assert.equal(body.timeout, 25);
        offsets.push(body.offset);
        if (offsets.length === 2) return new Response('', {status: 502});
        if (offsets.length === 3) {
            recovered();
            await new Promise<void>(resolve => init?.signal?.addEventListener('abort', () => resolve(), {once: true}));
            return Response.json({ok: true, result: []});
        }
        return Response.json({ok: true, result: [
            {update_id: 55, message: {chat: {id: 7, type: 'group'}, from: {id: 7, is_bot: false}, text: 'group'}},
            {update_id: 56, message: {chat: {id: 7, type: 'private'}, from: {id: 7, is_bot: true}, text: 'bot'}},
            {update_id: 57, message: {chat: {id: 7, type: 'private'}, from: {id: 7, is_bot: false}, text: 'person'}},
        ]});
    });
    const bot = await protocol.identify({}, empty), inbound = ingress();
    const adapter = new BotAdapter('telegram', protocol, bot, inbound, async () => {});
    const run = adapter.run(controller.signal);
    try {
        await retried;
        assert.deepEqual(offsets, [0, 58, 58]);
        assert.deepEqual(inbound.received.map(event => event.text), ['person']);
        assert.equal((await adapter.send({}, 'reply', '7', 'turn', empty)).providerId, '77');
        assert.deepEqual(sends, [{chat_id: '7', text: 'reply'}]);
    } finally {controller.abort(); await run;}
    const blocked = telegram({token: telegramToken}, async input => Response.json({ok: true, result: String(input).endsWith('/getMe') ?
        {id: 123, username: 'fixture_bot', is_bot: true} : {url: 'https://webhook.invalid'}}));
    await assert.rejects(blocked.identify({}, empty), {code: 'BOT_RECEIVER_CONFLICT'});
});

class SocketSample extends EventTarget {
    acks: unknown[] = [];
    send(value: string) {this.acks.push(JSON.parse(value));}
    close() {this.dispatchEvent(new Event('close'));}
    event(data: object) {this.dispatchEvent(new MessageEvent('message', {data: JSON.stringify(data)}));}
}

test('Slack checks the app token against Socket Mode hello, acknowledges envelopes and reconnects', async () => {
    const sockets: SocketSample[] = [], sends: unknown[] = [], controller = new AbortController();
    let app = 'A1', connected = 0;
    let resumed: () => void = () => {};
    const recovery = new Promise<void>(resolve => {resumed = resolve;});
    const protocol = slack({botToken: 'xoxb-fixture-bot-token', appToken: 'xapp-fixture-app-token'}, async (input, init) => {
        const method = new URL(String(input)).pathname.split('/').at(-1);
        if (method === 'auth.test') return Response.json({ok: true, bot_id: 'B1', user_id: 'U1', team_id: 'T1'});
        if (method === 'bots.info') return Response.json({ok: true, bot: {app_id: 'A1'}});
        if (method === 'apps.connections.open') return Response.json({ok: true, url: 'wss://wss-primary.slack.com/link'});
        sends.push(JSON.parse(String(init?.body)));
        return Response.json({ok: true, ts: '77'});
    }, () => {
        const socket = new SocketSample(); sockets.push(socket);
        queueMicrotask(() => {
            socket.event({type: 'hello', connection_info: {app_id: app}});
            if (sockets.length === 2) {
                socket.event(envelope('channel', 'U2'));
                socket.event(envelope('im', 'U2'));
            }
        });
        return socket as unknown as WebSocket;
    });
    const bot = await protocol.identify({}, empty);
    const inbound = ingress(() => setImmediate(() => sockets[1].close()));
    const adapter = new BotAdapter('slack', {...protocol, connect: (bot, input, ready, signal) => protocol.connect(bot, input, () => {
        ready(); if (++connected === 2) resumed();
    }, signal)}, bot, inbound, async () => {});
    const running = adapter.run(controller.signal);
    try {
        await recovery;
        assert.equal(inbound.received.length, 1);
        assert.deepEqual(sockets[1].acks, [{envelope_id: 'channel'}, {envelope_id: 'im'}]);
        assert.equal((await protocol.send('D1', 'hello', 'turn', empty)).providerId, '77');
        assert.equal((sends[0] as {channel: string}).channel, 'D1');
    } finally {controller.abort(); await running;}
    app = 'A2';
    await assert.rejects(protocol.identify({}, empty), {code: 'SLACK_APP_MISMATCH'});
});

function envelope(type: string, user: string) {
    return {type: 'events_api', envelope_id: type, payload: {type: 'event_callback', api_app_id: 'A1', team_id: 'T1',
        authorizations: [{team_id: 'T1', is_bot: true, user_id: 'U1'}], event_id: 'E1',
        event: {type: 'message', channel_type: type, channel: 'D1', user, text: 'private'}}};
}

test('Discord subscribes to DMs and handles Gateway resume, sends with a stable nonce and reports a rejected token', async () => {
    const user = {id: '123456789012345678', bot: true, username: 'Discord fixture'};
    const socket = Object.assign(new EventEmitter(), {user, login: async () => {
        socket.emit(Events.ClientReady, socket);
    }, destroy: async () => {}});
    const sends: unknown[] = [];
    let failed = false, ready = 0, reconnecting = 0;
    const protocol = discord({token: discordToken}, async (input, init) => {
        if (failed) return new Response('', {status: 401});
        if (String(input).endsWith('/users/@me')) return Response.json(user);
        sends.push(JSON.parse(String(init?.body)));
        return Response.json({id: 'receipt'});
    }, () => socket as unknown as Client);
    const bot = await protocol.identify({}, empty), controller = new AbortController(), inbound = ingress();
    const running = protocol.connect(bot, inbound, () => {ready++;}, controller.signal, () => {reconnecting++;});
    const message = {id: 'event', channelId: 'chat', channel: {type: ChannelType.DM}, content: 'hello', author: {id: 'sender', bot: false}};
    try {
        socket.emit(Events.MessageCreate, {...message, guildId: 'guild'});
        socket.emit(Events.MessageCreate, {...message, author: user});
        socket.emit(Events.ShardReconnecting, 0);
        socket.emit(Events.ShardResume, 0);
        socket.emit(Events.MessageCreate, message);
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(ready, 2);
        assert.equal(reconnecting, 1);
        assert.equal(inbound.received.length, 1);
        await protocol.send('chat', 'reply', 'operation', empty);
        assert.deepEqual(sends, [{content: 'reply', allowed_mentions: {parse: []}, nonce: 'operation0', enforce_nonce: true}]);
        failed = true;
        await assert.rejects(protocol.identify({}, empty), {code: 'BOT_CREDENTIAL_REJECTED'});
    } finally {controller.abort(); await running;}
});

test('Teams validates tenant and personal channel and sends through the authenticated Connector context', async t => {
    const callbacks = new TeamsCallbacks(), controller = new AbortController();
    const inputs = {tenantId: tenant, clientId: appId, clientSecret: 'sample-secret'};
    assert.throws(() => teams(inputs, callbacks, []), {code: 'TEAMS_TENANT_DENIED'});
    const outbound: string[] = [];
    const protocol = teams(inputs, callbacks, [tenant], async input => {
        if (String(input).includes('login.microsoftonline.com')) return Response.json({access_token: 'service-token', expires_in: 3600});
        outbound.push(String(input)); return Response.json({id: 'connector-receipt'});
    });
    const bot = await protocol.identify({}, empty);
    const activity = {id: 'event', type: 'message', channelId: 'msteams', text: 'hello', serviceUrl: 'https://smba.trafficmanager.net/teams',
        from: {id: '29:sender', aadObjectId: person}, recipient: {id: '28:' + appId}, conversation: {id: 'chat', conversationType: 'personal', tenantId: tenant}};
    const message = teamsMessage(bot, tenant, activity);
    assert.equal(message?.senderId, tenant + ':' + person);
    assert.equal(teamsMessage(bot, tenant, {...activity, conversation: {...activity.conversation, conversationType: 'groupChat'}}), undefined);
    assert.equal(teamsMessage(bot, tenant, {...activity, channelData: {tenant: {id: person}}}), undefined);
    assert.equal(teamsMessage(bot, tenant, {...activity, from: {...activity.from, role: 'bot'}}), undefined);
    assert.equal(teamsMessage(bot, tenant, {...activity, serviceUrl: 'https://smba.trafficmanager.net.invalid/teams'}), undefined);
    let markReady: () => void = () => {};
    const ready = new Promise<void>(resolve => {markReady = resolve;});
    const inbound = ingress();
    const running = protocol.connect(bot, inbound, markReady, controller.signal);
    try {
        await Promise.race([ready, running]);
        assert.equal(await callbackStatus(callbacks, activity), 401);
        const base64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
        const unsigned = base64({alg: 'none'}) + '.' + base64({iss: 'https://api.botframework.com', aud: appId}) + '.';
        assert.equal(await callbackStatus(callbacks, activity, 'Bearer ' + unsigned), 401);
        const signed = connectorFixture(t, activity.serviceUrl);
        assert.equal(await callbackStatus(callbacks, activity, signed), 200);
        assert.equal(inbound.received.length, 1);
        assert.equal(await callbackStatus(callbacks, {...activity, serviceUrl: 'https://smba.trafficmanager.net/other'}, signed), 401);
        assert.equal(await callbackStatus(callbacks, {...activity, conversation: {...activity.conversation, tenantId: person}}, signed), 200);
        assert.equal(inbound.received.length, 1);
        const receipt = await protocol.send(message!.replyContext, 'reply', 'turn', empty);
        assert.equal(receipt.providerId, 'connector-receipt');
        assert.deepEqual(outbound, ['https://smba.trafficmanager.net/teams/v3/conversations/chat/activities']);
    } finally {controller.abort(); await running;}
    const invalid = teams(inputs, callbacks, [tenant], async () => new Response('', {status: 400}));
    await assert.rejects(invalid.identify({}, empty), {code: 'TEAMS_ENTRA_CREDENTIAL_REJECTED'});
});

async function callbackStatus(callbacks: TeamsCallbacks, activity: object, authorization?: string) {
    const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(activity))]), {
        method: 'POST', url: '/api/channel/teams/' + appId, headers: {authorization, 'content-type': 'application/json'},
    });
    let result = 0;
    const response = {writeHead(status: number) {result = status; return this;}, end() {}};
    await callbacks['handle'](request as unknown as IncomingMessage, response as unknown as ServerResponse);
    return result;
}

function connectorFixture(t: TestContext, serviceurl: string) {
    const {privateKey, publicKey} = generateKeyPairSync('rsa', {modulusLength: 2048});
    const kid = 'fixture-connector';
    t.mock.method(https, 'request', ((options: {hostname: string; path: string}, respond: (response: Readable) => void) => {
        assert.equal(options.hostname, 'login.botframework.com');
        assert.equal(options.path, '/v1/.well-known/keys');
        const json = JSON.stringify({keys: [{...publicKey.export({format: 'jwk'}), kid, use: 'sig', alg: 'RS256'}]});
        return Object.assign(new EventEmitter(), {end: () => respond(Object.assign(Readable.from([json]), {statusCode: 200}))});
    }) as unknown as typeof https.request);
    const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const token = b64({alg: 'RS256', kid}) + '.' + b64({aud: appId, iss: 'https://api.botframework.com', nbf: now - 1, exp: now + 60, serviceurl});
    return 'Bearer ' + token + '.' + sign('RSA-SHA256', Buffer.from(token), privateKey).toString('base64url');
}

import assert from 'node:assert/strict';
import {mkdtemp, readdir, readFile, rm, stat} from 'node:fs/promises';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {test, type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {HostedChannelOptions} from '../plugins/nestos/host-user.ts';
import {createChannelHost} from '../plugins/nestos/host.ts';

const prefs = {projectId: 'local', agentId: 'default'};
const token = (id: string) => id + ':fixture-private-secret-' + id;
type Host = ReturnType<typeof createChannelHost>;
type User = ReturnType<Host['open']>;
type Delivery = {bot: string; recipient: string; text: string};

test('two users independently configure, confirm, converse and recover without crossing Bot or sender boundaries', {timeout: 30_000}, async t => {
    const directory = await mkdtemp(join(process.cwd(), 'node_modules', '.personal-bots-test-'));
    const platform = telegramSample(t);
    const alice = application('alice'), bob = application('bob');
    const allowed = new Set(['alice', 'bob']);
    const hosts = new Set<Host>(), users = new Set<User>();
    const openHost = () => {
        const host = createChannelHost(false, {wechat: false, platforms: ['telegram'], ownershipPath: join(directory, 'owners.sqlite')});
        hosts.add(host); return host;
    };
    const openUser = async (host: Host, owner: string, client: ReturnType<typeof application>) => {
        const user = host.open({ownerId: owner, directory: join(directory, owner), openApplication: client.open,
            authorized: async () => allowed.has(owner)});
        users.add(user); await user.start(); return user;
    };
    const close = async (host: Host, ...members: User[]) => {
        for (const user of members) {await user.close(); users.delete(user);}
        await host.close(); hosts.delete(host);
    };
    t.after(async () => {
        await Promise.allSettled([...users].map(user => user.close()));
        await Promise.allSettled([...hosts].map(host => host.close()));
        await rm(directory, {recursive: true, force: true});
    });

    const host = openHost();
    let one = await openUser(host, 'alice', alice), two = await openUser(host, 'bob', bob);
    const settings = await api(one, 'alice', '/status?catalog=1');
    assert.equal(settings.data.projects[0].id, 'local');
    assert.equal(settings.data.agents[0].id, 'default');
    const race = await Promise.all([api(one, 'alice', '', configure('900')), api(two, 'bob', '', configure('900'))]);
    assert.deepEqual(race.map(result => result.status).sort(), [200, 400]);
    assert.equal(race.find(result => result.status === 400)?.data.error.code, 'BOT_INSTALLATION_IN_USE');
    const firstWon = race[0].status === 200;
    await api(firstWon ? one : two, firstWon ? 'alice' : 'bob', '', {command: 'unlink'});
    assert.equal((await api(one, 'alice', '', configure('100'))).status, 200);
    assert.equal((await api(two, 'bob', '', configure('100'))).data.error.code, 'BOT_INSTALLATION_IN_USE');
    assert.equal((await api(two, 'bob', '', configure('200'))).status, 200);
    assert.equal((await api(one, 'alice', '', configure('200'))).data.error.code, 'BOT_INSTALLATION_CHANGED');
    assert.equal((await api(one, 'bob', '', {command: 'verify'})).status, 403);
    assert.ok(!JSON.stringify(await api(one, 'alice', '/status')).includes(token('100')));
    await assertEncrypted(directory, 'alice', token('100'));

    const expired = await verify(one, 'alice');
    const clock = Date.now;
    const future = t.mock.method(Date, 'now', () => clock() + 310_000);
    platform.push('100', 1, 5001, expired.command);
    try {
        await until(() => platform.offset('100') >= 2);
        assert.equal((await api(one, 'alice', '/status')).data.verification.candidate, undefined);
    } finally {future.mock.restore();}
    await bind(one, 'alice', platform, '100', 2, 5001);
    await bind(two, 'bob', platform, '200', 1, 5002);
    assert.equal((await api(one, 'alice', '/status')).data.sender, '5001');
    platform.push('100', 5, 5002, 'wrong sender fixture');
    platform.push('200', 4, 5001, 'crossed bot fixture');
    platform.push('100', 6, 5001, 'alice question');
    platform.push('100', 6, 5001, 'alice question duplicate');
    platform.push('200', 5, 5002, 'bob question');
    await until(() => alice.submitted.length === 1 && bob.submitted.length === 1);
    assert.deepEqual(alice.submitted, ['alice question']);
    assert.deepEqual(bob.submitted, ['bob question']);
    await until(() => platform.deliveries.some(entry => entry.bot === '100' && entry.recipient === '5001' && entry.text.includes('reply for alice')));
    await until(() => platform.deliveries.some(entry => entry.bot === '200' && entry.recipient === '5002' && entry.text.includes('reply for bob')));
    assert.ok(platform.deliveries.every(entry => entry.recipient === (entry.bot === '100' ? '5001' : '5002')));

    await close(host, one, two);
    const rebooted = openHost();
    one = await openUser(rebooted, 'alice', alice); two = await openUser(rebooted, 'bob', bob);
    await until(() => platform.offset('100') >= 7 && platform.offset('200') >= 6);
    platform.push('100', 7, 5001, 'pending at disable');
    platform.push('200', 6, 5002, 'pending at revocation');
    await until(() => alice.submitted.length === 2 && bob.submitted.length === 2 && platform.deliveries.length >= 6);
    await api(one, 'alice', '', {command: 'disable'});
    allowed.delete('bob');
    assert.equal((await api(two, 'bob', '/status')).status, 403);
    await two.close(); users.delete(two);
    const stopped = platform.deliveries.length;
    platform.push('100', 8, 5001, 'disabled');
    platform.push('200', 7, 5002, 'revoked');
    await delay(150);
    assert.equal(platform.deliveries.length, stopped);
    assert.equal(alice.submitted.length + bob.submitted.length, 4);
    await api(one, 'alice', '', {command: 'enable'});
    allowed.add('bob'); two = await openUser(rebooted, 'bob', bob);
    await until(() => platform.offset('100') >= 9 && platform.offset('200') >= 8);
    assert.equal(alice.submitted.length + bob.submitted.length, 4);
    await delay(1100);
    platform.push('100', 9, 5001, 'after resume');
    platform.push('200', 8, 5002, 'after authorization');
    await until(() => platform.deliveries.length === stopped + 4);
    assert.equal(alice.submitted.length + bob.submitted.length, 6);
    await api(one, 'alice', '', {command: 'unlink'});
    assert.equal((await api(one, 'alice', '/status')).data.bound, false);
    await api(two, 'bob', '', {command: 'unlink'});
    assert.equal((await api(two, 'bob', '', configure('100'))).status, 200);
    assert.equal((await api(two, 'bob', '/status')).data.bound, false);
});

function configure(bot: string) {return {command: 'configure', ...prefs, credentials: {token: token(bot)}};}
async function verify(user: User, owner: string) {
    const response = await api(user, owner, '', {command: 'verify'});
    assert.equal(response.status, 200);
    assert.match(response.data.result.link, /t\.me\/fixture_bot\?start=/);
    return response.data.result as {command: string};
}

async function bind(user: User, owner: string, platform: ReturnType<typeof telegramSample>, bot: string, order: number, sender: number) {
    const {command} = await verify(user, owner);
    platform.push(bot, order, sender, command);
    platform.push(bot, order + 1, sender + 500, command);
    await until(() => platform.offset(bot) >= order + 2);
    const {data} = await api(user, owner, '/status');
    assert.equal(data.bound, false);
    assert.equal(data.verification.candidate.sender, String(sender));
    assert.ok(!JSON.stringify(data).includes(command));
    const confirm = {command: 'confirm', challenge: data.verification.id, candidate: data.verification.candidate.id};
    assert.equal((await api(user, owner, '', confirm)).status, 200);
    assert.equal((await api(user, owner, '', confirm)).data.error.code, 'BOT_VERIFICATION_STALE');
    assert.equal((await api(user, owner, '/status')).data.bound, true);
}

async function api(user: User, owner: string, suffix: string, input?: object) {
    const request = Object.assign(Readable.from(input ? [Buffer.from(JSON.stringify(input))] : []), {
        method: input ? 'POST' : 'GET', url: '/api/channel' + suffix + (suffix.includes('?') ? '&' : '?') + 'platform=telegram',
        headers: {'x-nestos-user': owner, 'content-type': 'application/json'},
    });
    let status = 0, body = '';
    const response = {writeHead(value: number) {status = value;}, end(value: string) {body = value;}};
    await user.handle(request as unknown as IncomingMessage, response as unknown as ServerResponse);
    return {status, data: JSON.parse(body)};
}

function telegramSample(t: TestContext) {
    type Update = {update_id: number; message: {date: number; chat: {id: number; type: string}; from: {id: number; is_bot: boolean}; text: string}};
    const deliveries: Delivery[] = [], updates = new Map<string, Update[]>(), offsets = new Map<string, number>();
    t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
        const [, bot, method] = new URL(input).pathname.match(/^\/bot(\d+):[^/]+\/(\w+)$/) ?? [];
        assert.ok(bot);
        if (method === 'getMe') return Response.json({ok: true, result: {id: Number(bot), is_bot: true, username: 'fixture_bot'}});
        if (method === 'getWebhookInfo') return Response.json({ok: true, result: {url: ''}});
        const body = JSON.parse(String(init?.body));
        if (method === 'sendMessage') {
            deliveries.push({bot, recipient: body.chat_id, text: body.text});
            return Response.json({ok: true, result: {message_id: deliveries.length}});
        }
        assert.equal(method, 'getUpdates');
        offsets.set(bot, body.offset);
        await delay(15, undefined, {signal: init?.signal ?? undefined});
        return Response.json({ok: true, result: (updates.get(bot) ?? []).filter(item => item.update_id >= body.offset)});
    });
    return {deliveries, offset: (bot: string) => offsets.get(bot) ?? 0, push(bot: string, id: number, sender: number, text: string) {
        const list = updates.get(bot) ?? [];
        list.push({update_id: id, message: {date: Math.floor(Date.now() / 1000), chat: {id: sender, type: 'private'}, from: {id: sender, is_bot: false}, text}});
        updates.set(bot, list);
    }};
}

function application(owner: string) {
    const submitted: string[] = [], manifests = new Set<string>();
    const local = {project: {id: 'local'}, path: '/local', displayName: 'Local'};
    const client = {
        close: async () => {},
        services: {
            projects: {list: async () => [local], get: async () => local, forFolder: async () => local},
            commandBus: {execute: async () => ({entries: [{name: 'Default', target: {id: 'default', kind: 'agent'}}]})},
            sessionRepository: {getManifest: async (id: string) => {
                assert.ok(manifests.has(id));
                return {id, folder: '/local', branches: {main: {}}, currentBranch: 'main'};
            }},
        },
        backend: {
            readAgentProjectScopes: async () => ({}),
            createSessionDraft: async ({sessionId}: {sessionId: string}) => {manifests.add(sessionId); return sessionId;},
            submitSession: async (input: {source: {text: string}; submission: {id: string}}) => {
                submitted.push(input.source.text);
                return {operationId: input.submission.id, status: 'accepted'};
            },
            sessionResponse: async () => ({status: 'completed', text: 'reply for ' + owner}),
        },
    };
    return {submitted, open: (async () => client) as unknown as HostedChannelOptions['openApplication']};
}

async function assertEncrypted(root: string, owner: string, secret: string) {
    const path = join(root, owner), state = join(path, 'state-telegram');
    assert.equal((await stat(join(path, 'state-telegram.key'))).mode & 0o777, 0o600);
    for (const file of (await readdir(state)).filter(file => file.startsWith('channel.sqlite'))) {
        assert.ok(!(await readFile(join(state, file))).includes(secret));
    }
}

async function until(test: () => boolean) {
    const deadline = AbortSignal.timeout(12_000);
    while (!test()) await delay(20, undefined, {signal: deadline});
}

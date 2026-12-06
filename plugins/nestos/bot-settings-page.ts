import type {Platform} from '../bots/protocol.ts';

const labels = {slack: 'Slack', discord: 'Discord', telegram: 'Telegram', teams: 'Microsoft Teams'};
const fields = {
    slack: [['appToken', 'App-Level Token', 'password'], ['botToken', 'Bot Token', 'password']],
    discord: [['token', 'Bot Token', 'password']],
    telegram: [['token', 'BotFather Token', 'password']],
    teams: [['tenantId', 'Entra Tenant ID', 'text'], ['clientId', 'Entra Application ID', 'text'], ['clientSecret', 'Entra Client Secret', 'password']],
};

export function platformNav(platforms: readonly Platform[], selected: Platform | 'wechat', wechat: boolean, english: boolean) {
    const link = (id: string, name: string) =>
        `<a href="/api/channel?platform=${id}&amp;lang=${english ? 'en' : 'zh-CN'}"${id === selected ? ' aria-current="page"' : ''}>${name}</a>`;
    return '<nav aria-label="' + (english ? 'Message platforms' : '消息平台') + '">' +
        (wechat ? link('wechat', english ? 'WeChat' : '微信') : '') + platforms.map(id => link(id, labels[id])).join('') + '</nav>';
}

const zh = {
    project: '项目', agent: 'Agent', save: '保存项目和 Agent', configure: '验证并保存凭据', enable: '启用', disable: '停用',
    identify: '生成验证码', approve: '确认此账号', unlink: '解除绑定', unlinkPrompt: '解除此 Bot 绑定并删除凭据？',
    loading: '正在读取通道状态…', unavailable: '尚未配置', stopped: '已停用', starting: '正在连接', polling: '接收已就绪',
    degraded: '连接中断，正在重试', reauthenticate: '需要检查平台凭据或权限', bound: '已验证账号', unbound: '尚未验证账号',
    verification: '请在 5 分钟内把这条命令发送到 Bot 的单人私聊，再回到此页确认。', link: '打开 Telegram 完成验证',
    pending: '等待私聊验证消息', expired: '验证码已过期，请重新生成。', candidate: '待确认的外部账号',
    callback: 'Teams 消息回调地址', failed: '通道请求失败，请刷新后重试。', missingAgent: '请先选择可用的项目和 Agent。',
};
const en: typeof zh = {
    project: 'Project', agent: 'Agent', save: 'Save project and Agent', configure: 'Validate and save credentials', enable: 'Enable', disable: 'Disable',
    identify: 'Generate verification code', approve: 'Confirm this account', unlink: 'Unlink', unlinkPrompt: 'Unlink this bot and delete its credentials?',
    loading: 'Loading channel status…', unavailable: 'Unconfigured', stopped: 'Disabled', starting: 'Connecting', polling: 'Ready to receive',
    degraded: 'Disconnected, retrying', reauthenticate: 'Check platform credentials or permissions', bound: 'Verified account', unbound: 'Account unverified',
    verification: 'Within 5 minutes, send this command to the bot in a direct message and return here to confirm.', link: 'Verify in Telegram',
    pending: 'Waiting for your direct message', expired: 'Code expired. Generate a new code.', candidate: 'External account awaiting confirmation',
    callback: 'Teams messaging callback URL', failed: 'Channel request failed. Reload and try again.', missingAgent: 'Select an available project and Agent first.',
};

export function botSettingsPage(nonce: string, owner: string, platform: Platform, platforms: readonly Platform[], wechat: boolean, english: boolean) {
    const copy = english ? en : zh;
    const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
    return `<!doctype html><html lang="${english ? 'en' : 'zh-CN'}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${labels[platform]}</title>
<style nonce="${nonce}">
:root{color-scheme:light dark;font:15px system-ui,sans-serif}body{margin:0;color:CanvasText;background:Canvas}
main{max-width:560px;margin:auto;padding:clamp(16px,5vw,34px)}h1{font-size:24px}
nav,.actions{display:flex;gap:12px;flex-wrap:wrap}nav a[aria-current=page]{color:CanvasText;font-weight:700}a{color:LinkText}
form,section,label{display:grid;gap:8px}form,section{margin:16px 0}label{gap:4px}
input,button,select{font:inherit;padding:7px 10px;border:1px solid GrayText;border-radius:5px;background:Canvas;color:CanvasText;min-width:0}
button{cursor:pointer}button:disabled{cursor:wait}button.primary{background:#176842;color:white;border-color:#176842}
code{overflow-wrap:anywhere}.error{color:light-dark(#a22323,#ff9191)}[hidden]{display:none!important}p{margin:0 0 8px}
</style></head><body><main data-owner="${escape(owner)}" data-platform="${platform}">
${platformNav(platforms, platform, wechat, english)}<h1>${labels[platform]}</h1>
<p id="status" role="status">${copy.loading}</p><p id="error" class="error" role="alert"></p>
<section id="status-actions" hidden><div class="actions"><button id="toggle"></button>
<button id="verify">${copy.identify}</button><button id="unlink">${copy.unlink}</button></div></section>
<section id="callback" hidden><label>${copy.callback}<input id="callback-url" readonly></label></section>
<section id="verification" hidden><p id="verification-info">${copy.verification}</p><code id="command"></code>
<a id="deep-link" hidden target="_blank" rel="noopener noreferrer">${copy.link}</a><p id="verification-status" role="status"></p>
<button id="confirm" hidden>${copy.approve}</button></section>
<section id="settings" hidden>
<label>${copy.project}<select id="project" required></select></label><label>${copy.agent}<select id="agent" required></select></label>
<div class="actions"><button id="save" hidden>${copy.save}</button></div>
<form id="credentials" autocomplete="off">
${fields[platform].map(([name, label, type]) =>
    `<label>${label}<input name="${name}" type="${type}" autocomplete="off" maxlength="256" required></label>`).join('')}
<div><button class="primary">${copy.configure}</button></div></form></section>
</main><script nonce="${nonce}">(${botSettingsScript.toString()})(${JSON.stringify(copy)})</script></body></html>`;
}

interface Status {
    bot?: string; bound: boolean; enabled: boolean; sender?: string; senderName?: string; status: string; code?: string; failure?: string; callback?: string;
    verification?: {id: string; expires: number; candidate?: {id: string; sender: string; senderName?: string}};
    preferences?: {projectId: string; agentId: string};
}

// Runs in the isolated settings frame.
function botSettingsScript(copy: typeof zh) {
    const main = document.querySelector('main')!, query = 'platform=' + encodeURIComponent(main.dataset.platform!);
    const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
    const project = byId<HTMLSelectElement>('project'), agent = byId<HTMLSelectElement>('agent');
    const credentials = byId<HTMLFormElement>('credentials'), error = byId('error');
    const link = byId<HTMLAnchorElement>('deep-link'), command = byId('command');
    let status: Status, busy = false, timer = 0, catalogId = 0, disposed = false, watchUntil = Date.now() + 15_000;
    const request = async (suffix: string, params = '', body?: object) => {
        const res = await fetch('/api/channel' + suffix + '?' + query + params, {cache: 'no-store', method: body ? 'POST' : 'GET',
            headers: {'Content-Type': 'application/json', 'X-NestOS-User': main.dataset.owner!}, body: body && JSON.stringify(body)});
        const data = await res.json();
        if (!res.ok) throw new Error(data.error?.message ?? copy.failed);
        return data;
    };
    const report = (reason: unknown) => {error.textContent = reason instanceof Error ? reason.message : copy.failed;};
    const account = (id?: string, name?: string) => name ? name + ' (' + id + ')' : id;
    const setState = (state: Status) => {
        status = state;
        const health = state.status === 'stopped' && state.enabled ? copy.starting : copy[state.status as keyof typeof copy] || state.status;
        byId('status').textContent = state.bot ? [state.bot, health, state.bound ? copy.bound + ' · ' + account(state.sender, state.senderName) : copy.unbound].join(' · ') : copy.unavailable;
        error.textContent = state.failure || (state.code ? health + ' (' + state.code + ')' : '');
        byId('status-actions').hidden = !state.bot;
        byId('toggle').textContent = state.enabled ? copy.disable : copy.enable;
        byId('verify').hidden = !state.enabled || state.bound;
        byId('save').hidden = !state.bot;
        byId('callback').hidden = !state.callback;
        byId<HTMLInputElement>('callback-url').value = state.callback || '';
        const verification = state.verification, expired = (verification?.expires ?? 0) <= Date.now();
        const candidate = verification?.candidate;
        byId('verification').hidden = !verification;
        byId('verification-info').hidden = Boolean(candidate) || expired || !command.textContent;
        byId('verification-status').textContent = !verification ? '' : expired ? copy.expired : candidate ? copy.candidate + ' · ' + account(candidate.sender, candidate.senderName) : copy.pending;
        byId('confirm').hidden = expired || !candidate;
        if (candidate || expired || !verification) {command.textContent = ''; link.hidden = true; link.removeAttribute('href');}
        schedule();
    };
    const schedule = () => {
        window.clearTimeout(timer);
        const pairing = status?.verification && !status.verification.candidate && status.verification.expires > Date.now();
        const connecting = status?.enabled && status.status === 'stopped' && Date.now() < watchUntil;
        if (!disposed && !document.hidden && (pairing || connecting)) timer = window.setTimeout(poll, pairing ? 1800 : 1200);
    };
    const poll = async () => {
        if (busy) return schedule();
        try {
            const observed = status, data = await request('/status');
            if (!busy && observed === status) setState(data);
        } catch (reason) {report(reason); schedule();}
    };
    const options = (select: HTMLSelectElement, items: Array<{id: string; name: string}>, selected?: string) =>
        select.replaceChildren(...items.map(item => new Option(item.name, item.id, false, item.id === selected)));
    const catalog = async (selected?: string) => {
        const id = ++catalogId;
        const data = await request('/status', '&catalog=1' + (selected ? '&project=' + encodeURIComponent(selected) : ''));
        if (id !== catalogId || disposed) return;
        options(project, data.projects, data.selected);
        options(agent, data.agents, data.preferences?.agentId);
        byId('settings').hidden = false;
        if (!selected) setState(data);
    };
    const mutate = async (action: string, extra?: object) => {
        if (busy || disposed) return;
        busy = true;
        const controls = [...main.querySelectorAll<HTMLButtonElement>('button')];
        controls.forEach(control => {control.disabled = true;});
        error.textContent = '';
        try {
            const {result, state} = await request('', '', {command: action, projectId: project.value, agentId: agent.value, ...extra});
            if (result?.command) command.textContent = result.command;
            if (result?.link) {link.href = result.link; link.hidden = false;}
            watchUntil = Date.now() + 15_000;
            setState(state);
        } catch (reason) {report(reason);}
        finally {busy = false; controls.forEach(control => {control.disabled = false;});}
    };
    project.onchange = () => {
        agent.replaceChildren();
        void catalog(project.value).catch(report);
    };
    credentials.onsubmit = event => {
        event.preventDefault();
        if (!agent.value) return report(new Error(copy.missingAgent));
        const input = Object.fromEntries(new FormData(credentials));
        credentials.reset();
        void mutate('configure', {credentials: input});
    };
    byId('save').onclick = () => {if (agent.value) void mutate('save'); else report(new Error(copy.missingAgent));};
    byId('toggle').onclick = () => {void mutate(status.enabled ? 'disable' : 'enable');};
    byId('verify').onclick = () => {void mutate('verify');};
    byId('unlink').onclick = () => {if (window.confirm(copy.unlinkPrompt)) void mutate('unlink');};
    byId('confirm').onclick = () => {void mutate('confirm', {challenge: status.verification?.id, candidate: status.verification?.candidate?.id});};
    document.addEventListener('visibilitychange', () => {if (status) schedule();});
    window.addEventListener('pagehide', () => {disposed = true; window.clearTimeout(timer);}, {once: true});
    void catalog().catch(report);
}

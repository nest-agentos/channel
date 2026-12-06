import {randomUUID} from 'node:crypto';
import {createServer, type IncomingMessage, type ServerResponse} from 'node:http';
import type {HttpRouteHandler} from '@microsoft/teams.apps';
import {audit, ChannelError} from '../../core/diagnostics.ts';
import {object, string} from './protocol.ts';

export const callbackPath = '/api/channel/teams/';
export class TeamsCallbacks {
    private readonly routes = new Map<string, HttpRouteHandler>();

    register(id: string, handler: HttpRouteHandler) {
        if (this.routes.has(id)) throw new ChannelError('BOT_INSTALLATION_IN_USE', '此 Teams Bot 已有接收端。');
        this.routes.set(id, handler);
        return () => this.routes.delete(id);
    }

    async listen(port: number) {
        const server = createServer({requestTimeout: 15_000, headersTimeout: 5000}, (req, res) => void this.handle(req, res));
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(port, '127.0.0.1', () => {server.off('error', reject); resolve();});
        });
        return () => new Promise<void>((resolve, reject) => {
            server.close(error => error ? reject(error) : resolve());
            server.closeAllConnections();
        });
    }

    private async handle(req: IncomingMessage, res: ServerResponse) {
        const started = Date.now(), id = randomUUID();
        let status = 500, code = 'TEAMS_CALLBACK_FAILED';
        try {
            const path = new URL(req.url ?? '/', 'http://localhost').pathname;
            const bot = path.startsWith(callbackPath) ? path.slice(callbackPath.length) : '';
            const handler = this.routes.get(bot);
            if (!handler || req.method !== 'POST') {status = 404; code = 'TEAMS_RECEIVER_UNAVAILABLE'; return;}
            if (!connectorBearer(req.headers.authorization, bot)) {status = 401; code = 'TEAMS_CONNECTOR_TOKEN_INVALID'; return;}
            if (req.headers['content-type']?.split(';')[0] !== 'application/json') {status = 415; code = 'TEAMS_BODY_FORMAT'; return;}
            const body = await readTeamsBody(req);
            if (!teamsServiceUrl(body.serviceUrl)) {status = 400; code = 'TEAMS_SERVICE_URL_INVALID'; return;}
            ({status} = await handler({body, headers: {authorization: req.headers.authorization!}}));
            code = status === 401 ? 'TEAMS_CONNECTOR_AUTH_REJECTED' : status === 503 ? 'TEAMS_RECEIVER_BUSY' : 'TEAMS_CALLBACK_DISPATCHED';
        } catch (error) {
            if (error instanceof ChannelError) {status = 400; code = error.code;}
        } finally {
            audit('teams.callback', id, started, status >= 400, code);
            res.writeHead(status, {'Cache-Control': 'no-store'}).end();
        }
    }
}

// Reject unsupported token shapes before the SDK verifies the signature and signed claims.
function connectorBearer(header: string | undefined, bot: string) {
    if (!header?.startsWith('Bearer ')) return false;
    const [protectedHeader, claims, signature, extra] = header.slice(7).split('.');
    if (!protectedHeader || !claims || !signature || extra !== undefined) return false;
    try {
        const decode = (part: string) => object(JSON.parse(Buffer.from(part, 'base64url').toString()));
        const metadata = decode(protectedHeader), payload = decode(claims);
        return metadata.alg === 'RS256' && !!string(metadata.kid) && payload.iss === 'https://api.botframework.com'
            && payload.aud === bot && Number.isFinite(payload.exp) && Number.isFinite(payload.nbf);
    } catch {return false;}
}

async function readTeamsBody(req: IncomingMessage) {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        if (size > 128 * 1024) throw new ChannelError('TEAMS_BODY_LIMIT', 'Teams 回调过大。');
        chunks.push(Buffer.from(chunk));
    }
    try {return object(JSON.parse(Buffer.concat(chunks).toString()));}
    catch {throw new ChannelError('TEAMS_BODY_FORMAT', 'Teams 回调 JSON 无效。');}
}

export function teamsServiceUrl(value: unknown) {
    try {
        const url = new URL(string(value));
        if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) return;
        if (url.hostname === 'smba.trafficmanager.net' || /(^|\.)botframework\.com$/.test(url.hostname)) return url.href;
    } catch { /* Ignore unsupported service URLs. */ }
}

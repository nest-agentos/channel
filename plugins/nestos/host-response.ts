import {randomUUID} from 'node:crypto';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {ChannelError} from '../../core/diagnostics.ts';

export function field(value: unknown): string {
    if (typeof value !== 'string' || !value.length || value.length > 128)
        throw new ChannelError('CHANNEL_INPUT_INVALID', '请检查所选项目、Agent 或 PIN。');
    return value;
}

export async function readInput(request: IncomingMessage): Promise<Record<string, unknown>> {
    if (request.headers['content-type'] !== 'application/json')
        throw new ChannelError('CHANNEL_INPUT_FORMAT', '设置操作须使用 JSON。');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
        const data = Buffer.from(chunk);
        size += data.length;
        if (size > 4096) throw new ChannelError('CHANNEL_INPUT_LIMIT', '设置参数过长。');
        chunks.push(data);
    }
    try {
        const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch { /* Report the same malformed input classification. */ }
    throw new ChannelError('CHANNEL_INPUT_INVALID', '无法读取设置操作。');
}

export function json(response: ServerResponse, status: number, value: unknown) {
    response.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'});
    response.end(JSON.stringify(value));
}

export function html(response: ServerResponse, content: (nonce: string) => string) {
    const nonce = randomUUID();
    response.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Security-Policy': `default-src 'none'; frame-ancestors 'self'; connect-src 'self'; img-src data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'`,
        'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff'});
    response.end(content(nonce));
}

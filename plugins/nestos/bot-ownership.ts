import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {ChannelError} from '../../core/diagnostics.ts';
import type {Platform} from '../bots/protocol.ts';

export class BotOwnership {
    private readonly db: DatabaseSync;
    constructor(file: string) {
        this.db = new DatabaseSync(file, {timeout: 3000});
        this.db.exec('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS bots (installation TEXT PRIMARY KEY, owner TEXT NOT NULL, platform TEXT NOT NULL)');
    }

    claim(platform: Platform, botId: string, owner: string) {
        const key = installationKey(platform, botId);
        this.db.prepare('INSERT OR IGNORE INTO bots VALUES (?, ?, ?)').run(key, owner, platform);
        if (this.db.prepare('SELECT owner FROM bots WHERE installation = ?').get(key)?.owner !== owner)
            throw new ChannelError('BOT_INSTALLATION_IN_USE', '此 Bot 已由另一位 NestOS 用户绑定或正在验证。');
    }

    retain(platform: Platform, botId: string, owner: string) {
        this.db.prepare('DELETE FROM bots WHERE owner = ? AND platform = ? AND installation != ?')
            .run(owner, platform, installationKey(platform, botId));
    }

    release(platform: Platform, owner: string) {
        this.db.prepare('DELETE FROM bots WHERE owner = ? AND platform = ?').run(owner, platform);
    }

    close() {this.db.close();}
}

function installationKey(platform: Platform, id: string) {
    return createHash('sha256').update(platform + '\0' + id).digest('hex');
}

import type { DatabaseSync } from "node:sqlite";

/**
 * Project bots are removed. Drops their observation metadata, credential history and access grants with their rows.
 * Bot identities become tombstones like any removed agent (#215): signed out, out of every channel, without unsent
 * uploads; their past messages stay with their author and read as ordinary hive messages. The
 * tombstones take the worker role, which is how history already reads an author it cannot resolve: no API serves the
 * removed `bot` role. Scheduled maintenance (`hivemind gc`) removes the files only those uploads referenced.
 */
export function dropProjectBots(db: DatabaseSync): void {
  db.prepare(`UPDATE agents SET removed_at = ?, online = 0, token_hash = lower(hex(randomblob(32)))
    WHERE role = 'bot' AND removed_at IS NULL`).run(Date.now());
  db.exec(`DELETE FROM channel_members WHERE agent_id IN (SELECT id FROM agents WHERE role = 'bot');
    DELETE FROM reads WHERE agent_id IN (SELECT id FROM agents WHERE role = 'bot');
    DELETE FROM upload_reservations WHERE actor_id IN (SELECT id FROM agents WHERE role = 'bot');
    DELETE FROM attachments WHERE message_id IS NULL AND created_by IN (SELECT id FROM agents WHERE role = 'bot');
    UPDATE message_provenance SET source = 'hive' WHERE source = 'bot';`);
  db.exec(`UPDATE agents SET role = 'worker' WHERE role = 'bot';
    DROP TABLE IF EXISTS bot_events;
    DROP TABLE IF EXISTS bot_credentials;
    DROP TABLE IF EXISTS bot_access;`);
}

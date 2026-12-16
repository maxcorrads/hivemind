import type { DatabaseSync } from "node:sqlite";

/**
 * Telegram is removed. Drops every table of the bridge, with their rows and indexes: the polling state, topic and
 * message mappings, held updates, the outbox and its delivery parts, outbound failures and the inbound quarantine,
 * plus the per-bot routing tables the bridge created on its own start. Messages the Human sent from Telegram stay,
 * as messages from Hivemind. Messages, channels and projects are otherwise untouched.
 */
export function dropTelegram(db: DatabaseSync): void {
  db.exec(`DROP TABLE IF EXISTS telegram_state;
    DROP TABLE IF EXISTS telegram_bot_state;
    DROP TABLE IF EXISTS telegram_bot_identities;
    DROP TABLE IF EXISTS telegram_routing_migrations;
    DROP TABLE IF EXISTS telegram_topics;
    DROP TABLE IF EXISTS telegram_out;
    DROP TABLE IF EXISTS telegram_in;
    DROP TABLE IF EXISTS telegram_hold;
    DROP TABLE IF EXISTS telegram_pending;
    DROP TABLE IF EXISTS telegram_delivery_parts;
    DROP TABLE IF EXISTS telegram_failures;
    DROP TABLE IF EXISTS telegram_update_failures;
    UPDATE message_provenance SET source = 'hive' WHERE source = 'telegram';`);
}

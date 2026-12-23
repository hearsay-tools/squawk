/** The settings screen loads this module too, so it imports nothing. */

/** The task states that a webhook with no stored `triggers` gets: those that end a task or need a person. */
export const DEFAULT_WEBHOOK_TRIGGERS = ['needs-you', 'failed', 'done', 'cancelled'] as const;

/** The request bodies, the stored form and the settings screen share these bounds. */
export const WEBHOOKS_MAX = 16;
export const WEBHOOK_NAME_MAX_LENGTH = 80;
export const WEBHOOK_DESCRIPTION_MAX_LENGTH = 1000;
export const WEBHOOK_URL_MAX_LENGTH = 2048;
export const WEBHOOK_TOKEN_MAX_LENGTH = 1024;
/** Generated on create, never edited. `task-webhook` names the entry read from the old single key. */
export const WEBHOOK_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export const AGENT_REPORT_TITLE_MAX_LENGTH = 200;
export const AGENT_REPORT_MESSAGE_MAX_LENGTH = 64 * 1024;
/** The hand-off note, bounded like a session message. */
export const HANDOFF_MESSAGE_MAX_LENGTH = 100_000;

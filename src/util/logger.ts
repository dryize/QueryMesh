import pino from "pino";

/** Structured logger. Level via LOG_LEVEL (default "info"). Writes JSON to stdout. */
export const logger = pino({ level: process.env.LOG_LEVEL ?? "info" });

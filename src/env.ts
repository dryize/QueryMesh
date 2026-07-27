// Load .env into process.env before anything reads it.
// Imported FIRST (before any config/db module) by every entrypoint.
import "dotenv/config";

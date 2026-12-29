import { PLUGIN_ID, VERSION } from "./contract.mjs";
import { Client } from "pg";
import { usePgDriver } from "./queue-sink-330c991e.mjs";
import { ADMIN_PAGES, ADMIN_WIDGETS, ALLOWED_HOSTS, CAPABILITIES, CRON_JOBS, CRON_TIMEOUT_MS, HEAVY_JOBS, KV_CRON_OWED, PLUGIN_LABELS, SAME_INVOCATION_MS, STORAGE, TURN_REQUESTS, cookielessAnalytics, createPlugin, cronDispatcher, ensureCron, resetCronTurns } from "./src-fed3892b.mjs";
// src/postgres.ts
/**
* Runtime entry for the analytics tables on Postgres (plugin option `engine: "postgres"`): the default entry plus
* the node-postgres driver. Requires `pg` in the site (`pnpm add pg`) and a Hyperdrive binding.
*/
usePgDriver((connectionString) => new Client({
	connectionString,
	connectionTimeoutMillis: 5e3,
	query_timeout: 15e3
}));
export { ADMIN_PAGES, ADMIN_WIDGETS, ALLOWED_HOSTS, CAPABILITIES, CRON_JOBS, CRON_TIMEOUT_MS, HEAVY_JOBS, KV_CRON_OWED, PLUGIN_ID, PLUGIN_LABELS, SAME_INVOCATION_MS, STORAGE, TURN_REQUESTS, VERSION, cookielessAnalytics, cookielessAnalytics as default, createPlugin, cronDispatcher, ensureCron, resetCronTurns };

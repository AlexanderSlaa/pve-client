import type {Agent} from "node:https";
import type {Client} from "../index";

/**
 * TLS options for a console websocket. An explicit `rejectUnauthorized` wins; otherwise the client's
 * own `agent` (its CA, its certificate checks) applies, as it does to the REST calls; without one,
 * Node's default, which verifies the certificate. Only `wss:` URLs get the agent: an https agent
 * cannot carry a plain `ws:` connection.
 */
export function websocketTls(client: Client, websocketUrl: string, rejectUnauthorized?: boolean): { agent?: Agent; rejectUnauthorized?: boolean } {
    const agent = new URL(websocketUrl).protocol === "wss:" ? client.httpsAgent() : undefined;
    return {
        ...(agent ? {agent} : {}),
        ...(rejectUnauthorized !== undefined ? {rejectUnauthorized} : {}),
    };
}

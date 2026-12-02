/* Auto-generated Proxmox VE TypeScript client.
 * - Includes ALL endpoints found in the provided spec.json
 * - Generates TSDoc for every endpoint function (description + @endpoint + parameter list)
 */
import {Agent} from "node:https";
import native_fetch from "./fetch";
import Access from "./api/access";
import type {ClusterAPI} from "./api/cluster/types";
import Cluster from "./api/cluster";
import type {NodesAPI} from "./api/nodes/types";
import Nodes from "./api/nodes";
import Pools from "./api/pools";
import Storage from "./api/storage";
import type {AnyArgs, API, MethodKey, Params, Ret} from "./api";
import Version from "./api/version";
import {Display, type DisplayOptions} from "./helpers/Display";
import {Terminal, type TerminalOptions} from "./helpers/Terminal";
import {TimerPulledEventEmitter} from "./helpers/TimerPulledEventEmitter";


export type FetchLike<Input extends string | URL | Request = string | URL | Request, Init extends RequestInit = RequestInit, Out extends Response = Response> = (input: Input, init?: Init) => Promise<Out>;

export type ClientOptions = (
    {
        /** API token string, either full "PVEAPIToken=user@realm!token=secret" or shorthand "user@realm!token=secret" */
        apiToken: string;
    } |
    {
        username: string;
        password: string;
        /** Defaults to "pam" */
        realm?: string;
        /**
         * Called when the account needs a second factor. Return the code the user entered: 6-8 digits is
         * sent as TOTP, anything else as a recovery key; a `totp:`/`recovery:`/`yubico:`/`webauthn:` prefix
         * is passed through. Without it, a 2FA account fails with a clear error.
         */
        tfa?: (challenge: TfaChallenge) => Promise<string | undefined> | string | undefined;
    } |
    {
        /**
         * An existing ticket session, e.g. restored from storage or obtained through OpenID login
         * (`api.access.openid.login`). There is no password: when it nears expiry or Proxmox answers 401
         * the ticket is renewed with itself. If renewal fails, the request fails.
         */
        session: PveSession;
    }
    ) & {
    /** Base URL like https://pve.example.com:8006 */
    baseUrl: string;
    /** Defaults to "/api2/json" */
    apiPath?: string;
    fetch?: FetchLike;
    agent?: Agent
}

type AuthState = { ticket?: string; csrf?: string; username?: string; issued?: number };

/** A Proxmox ticket session. */
export type PveSession = { ticket: string; csrf: string; /** `user@realm` */ username: string; /** Epoch ms of login or last renewal. Defaults to now. */ issued?: number };

/** What Proxmox asked for in the second login step. */
export type TfaChallenge = { username: string; ticket: string; /** Raw challenge JSON from the ticket, when parseable. */ info?: unknown };

/** Proxmox tickets last two hours; renew after this long. */
export const TICKET_RENEW_AFTER_MS = 60 * 60 * 1000;

/** `123456` -> `totp:123456`, other text -> `recovery:text`, an explicit `kind:` prefix is kept. */
export function tfaAnswer(code: string): string {
    const value = code.trim().replace(/\s+/g, "");
    if (/^(totp|recovery|yubico|webauthn):/.test(value)) return value;
    return /^\d{6,8}$/.test(value) ? `totp:${value}` : `recovery:${value}`;
}
type ClusterResource = ClusterAPI["/cluster/resources"]["GET"]["return"][number];
type ClusterTask = ClusterAPI["/cluster/tasks"]["GET"]["return"][number];
type TaskStatusReturn = NodesAPI["/nodes/{node}/tasks/{upid}/status"]["GET"]["return"];
type TaskLogLine = NodesAPI["/nodes/{node}/tasks/{upid}/log"]["GET"]["return"][number];

export type TaskState = "running" | "stopped" | "failed";

const isTaskSuccess = (exitstatus: string | undefined): boolean =>
    exitstatus === "OK" || /^WARNINGS: \d+$/.test(exitstatus ?? "");
export type TaskUpdate = {
    logs: string[];
    status: TaskState;
    $status: TaskStatusReturn;
};
export type TaskUpdateHandler = (input: TaskUpdate) => void | Promise<void>;
export type TaskSubscription = {
    stop: () => void;
    readonly stopped: boolean;
};

export type APIClient = {
    access: ReturnType<typeof Access>;
    cluster: ReturnType<typeof Cluster>;
    nodes: ReturnType<typeof Nodes>;
    pools: ReturnType<typeof Pools>;
    storage: ReturnType<typeof Storage>;
    version: ReturnType<typeof Version>;
};


export class Client {
    private readonly baseUrl: string;
    private readonly apiPath: string;
    private readonly fetchImpl: FetchLike;
    private readonly opts: ClientOptions;
    private auth: AuthState = {};
    private renewing?: Promise<this>;
    private readonly sessionListeners = new Set<(session: PveSession) => void>();
    private readonly eventMonitors = new Map<string, TimerPulledEventEmitter<any>>();

    /**
     * Structured API surface generated from the spec.
     * Example:
     * ```ts
     * client.api.cluster.replication.read({})
     * client.api.cluster.replication.id("100-1").read({})
     * ```
     */
    public readonly api: APIClient;

    public readonly task = {
        listen: (
            upid: string,
            handler: TaskUpdateHandler = async () => undefined,
            checkInterval = 2000
        ): TaskSubscription => {
            const node = this.getNodeFromUPID(upid);
            const logLines: string[] = [];
            let stopped = false;
            let inFlight = false;
            let knownLogCount = 0;
            let previousStatus: TaskState | undefined;

            const stop = () => {
                stopped = true;
                clearInterval(interval);
            };

            const run = async () => {
                if (stopped || inFlight) return;
                inFlight = true;
                try {
                    const [status, logs] = await Promise.all([
                        this.request("/nodes/{node}/tasks/{upid}/status", "GET", {
                            $path: {node, upid},
                        } as any) as Promise<TaskStatusReturn>,
                        this.request("/nodes/{node}/tasks/{upid}/log", "GET", {
                            $path: {node, upid},
                        } as any) as Promise<TaskLogLine[]>,
                    ]);

                    let logsChanged = false;
                    for (const log of logs) {
                        const index = Number(log.n);
                        if (Number.isFinite(index) && index >= 0) {
                            if (logLines[index] !== log.t) {
                                logLines[index] = log.t;
                                logsChanged = true;
                            }
                        } else {
                            logLines.push(log.t);
                            logsChanged = true;
                        }
                    }

                    if (logs.length !== knownLogCount) {
                        knownLogCount = logs.length;
                        logsChanged = true;
                    }

                    // Proxmox treats "OK" and "WARNINGS: <n>" as successful exit statuses.
                    const statusState: TaskState =
                        status.status === "stopped" && !isTaskSuccess(status.exitstatus)
                            ? "failed"
                            : status.status;
                    const statusChanged = previousStatus !== statusState;

                    if (logsChanged || statusChanged) {
                        await handler({
                            logs: logLines.filter((line): line is string => typeof line === "string"),
                            status: statusState,
                            $status: status,
                        });
                    }

                    previousStatus = statusState;
                    if (statusState !== "running") {
                        stop();
                    }
                } finally {
                    inFlight = false;
                }
            };

            const interval = setInterval(() => {
                void run();
            }, Math.max(250, checkInterval));
            void run();

            return {
                stop,
                get stopped() {
                    return stopped;
                },
            };
        },

        wait: (
            upid: string,
            handler: TaskUpdateHandler = async () => undefined,
            checkInterval = 2000
        ): Promise<string[]> =>
            new Promise<string[]>((resolve, reject) => {
                const subscription = this.task.listen(
                    upid,
                    async (input) => {
                        try {
                            await handler(input);
                        } catch (error) {
                            subscription.stop();
                            reject(error);
                            return;
                        }

                        if (input.status === "failed") {
                            subscription.stop();
                            reject(input);
                            return;
                        }
                        if (input.status === "stopped") {
                            subscription.stop();
                            resolve(input.logs);
                        }
                    },
                    checkInterval
                );
            }),
    };

    public readonly helpers = {
        /**
         * xterm.js terminal helper (`termproxy`): a VM's serial port, or a container's console.
         *
         * Works with ticket sessions and with API tokens. A token needs qemu-server 9.1.7 /
         * pve-container 6.1.3 or newer on the node: older termproxy refuses token-owned tickets, and
         * the session then ends with `TERMINAL_SIGN_IN_REFUSED`.
         */
        terminal: (vmid: string | number, options?: TerminalOptions): Terminal => new Terminal(vmid, this, options),
        /**
         * noVNC display helper. Pass `{ticket}` to reuse a vncproxy ticket created earlier
         * (e.g. by another process), so the browser's VNC password still matches.
         */
        display: (vmid: string | number, options?: DisplayOptions): Display => new Display(vmid, this, options),
    };

    public readonly events = {
        resources: (): TimerPulledEventEmitter<Record<string, ClusterResource>> => {
            const existing = this.eventMonitors.get("resources");
            if (existing) return existing as TimerPulledEventEmitter<Record<string, ClusterResource>>;

            const monitor = new TimerPulledEventEmitter<Record<string, ClusterResource>>(async ({publish}) => {
                const resources = await this.request("/cluster/resources", "GET", {
                    $query: {type: "vm"},
                } as any) as ClusterResource[];
                for (const resource of resources) {
                    if (!resource.id) continue;
                    publish(resource.id, resource);
                }
            });
            this.eventMonitors.set("resources", monitor);
            return monitor;
        },

        tasks: (): TimerPulledEventEmitter<Record<string, ClusterTask> & {task: ClusterTask}> => {
            const existing = this.eventMonitors.get("tasks");
            if (existing) return existing as TimerPulledEventEmitter<Record<string, ClusterTask> & {task: ClusterTask}>;

            const monitor = new TimerPulledEventEmitter<Record<string, ClusterTask> & {task: ClusterTask}>(async ({publish}) => {
                const tasks = await this.request("/cluster/tasks", "GET", {} as any) as ClusterTask[];
                for (const task of tasks) {
                    if (!task.upid) continue;
                    publish(task.upid, task);
                }
            });
            // Convenience event: subscribe to all task updates with a single event name.
            monitor.filter(
                () => true,
                (task) => {
                    monitor.emit("task", task);
                }
            );
            this.eventMonitors.set("tasks", monitor);
            return monitor;
        },

        stopListening: (): void => {
            for (const monitor of this.eventMonitors.values()) {
                monitor.destroy();
            }
            this.eventMonitors.clear();
        },
    };

    constructor(options: ClientOptions) {
        this.opts = options;
        this.baseUrl = options.baseUrl.replace(/\/+$/, "");
        this.apiPath = (options.apiPath ?? "/api2/json").replace(/\/+$/, "");
        if (options.fetch) {
            this.fetchImpl = options.fetch;
        } else if (options.agent) {
            this.fetchImpl = native_fetch;
        } else if (typeof globalThis.fetch === "function") {
            this.fetchImpl = globalThis.fetch.bind(globalThis);
        } else {
            this.fetchImpl = native_fetch;
        }
        if ("session" in options) {
            this.auth = { ticket: options.session.ticket, csrf: options.session.csrf, username: options.session.username, issued: options.session.issued ?? Date.now() };
        }
        this.api = createAPI(this);
    }

    /** The current ticket session (password and session auth), or undefined before login / for API tokens. */
    get session(): PveSession | undefined {
        const {ticket, csrf, username, issued} = this.auth;
        return ticket && csrf && username ? {ticket, csrf, username, issued: issued ?? Date.now()} : undefined;
    }

    /** Subscribe to new sessions (login, renewal), e.g. to persist them. Returns an unsubscribe function. */
    onSession(listener: (session: PveSession) => void): () => void {
        this.sessionListeners.add(listener);
        return () => this.sessionListeners.delete(listener);
    }

    private setSession(data: any, fallbackUser: string): void {
        if (!data?.ticket || !data?.CSRFPreventionToken) {
            throw new Error("Invalid login response: missing ticket or CSRFPreventionToken.");
        }
        this.auth = {ticket: data.ticket, csrf: data.CSRFPreventionToken, username: data.username ?? fallbackUser, issued: Date.now()};
        const session = this.session!;
        for (const listener of this.sessionListeners) listener(session);
    }

    /**
     * Renews the ticket using the current one as the password (what the Proxmox web UI does).
     * Concurrent calls share one request.
     */
    renew(): Promise<this> {
        if (!this.auth.ticket || !this.auth.username) return Promise.reject(new Error("renew() needs an existing ticket session."));
        const {ticket, username} = this.auth;
        this.renewing ??= (async () => {
            const data: any = await this.request("/access/ticket", "POST", {$body: {username, password: ticket} as any} as any);
            this.setSession(data, username);
            return this;
        })().finally(() => { this.renewing = undefined; });
        return this.renewing;
    }

    /**
     * Log in using username/password (ticket + CSRF).
     * Only applicable if you constructed the client with username/password.
     */
    async login(): Promise<this> {
        if (!("username" in this.opts)) {
            throw new Error("login() is only available for username/password auth.");
        }
        const realm = this.opts.realm ?? "pam";
        const username = this.opts.username;
        const realmField = username.includes("@") ? {} : {realm};
        const fullName = username.includes("@") ? username : `${username}@${realm}`;
        this.auth = {};

        // Proxmox: POST /access/ticket with form fields username, password (realm is part of username)
        const first: any = await this.request("/access/ticket", 'POST', {
            $body: {username, password: this.opts.password, ...realmField, "new-format": 1} as any,
        } as any);

        const challenge: string = first?.ticket ?? "";
        if (first?.NeedTFA || challenge.includes("!tfa!")) {
            const code = await this.opts.tfa?.({username: fullName, ticket: challenge, info: parseChallenge(challenge)});
            if (!code) throw new Error("Two-factor authentication is required for this account.");
            const second: any = await this.request("/access/ticket", 'POST', {
                $body: {username, password: tfaAnswer(code), ...realmField, "tfa-challenge": challenge, "new-format": 1} as any,
            } as any);
            this.setSession(second, fullName);
            return this;
        }

        this.setSession(first, fullName);
        return this;
    }

    private buildUrl(path: string, query?: Record<string, any>): string {
        const url = new URL(this.baseUrl + this.apiPath + path);
        if (query) {
            for (const [k, v] of Object.entries(query)) {
                if (v === undefined || v === null) continue;
                if (Array.isArray(v)) for (const item of v) url.searchParams.append(k, String(item));
                else url.searchParams.set(k, String(v));
            }
        }
        return url.toString();
    }

    url(path: string, query?: Record<string, any>): string {
        return this.buildUrl(path, query);
    }

    sessionCookie(): string | undefined {
        if (!this.auth.ticket) return undefined;
        return `PVEAuthCookie=${this.auth.ticket}`;
    }

    /** The `agent` the client was created with (CA, certificate checks), also used by the console helpers. */
    httpsAgent(): Agent | undefined {
        return this.opts.agent;
    }

    tokenAuthorizationHeader(): string | undefined {
        if (!("apiToken" in this.opts)) return undefined;
        return this.opts.apiToken.startsWith("PVEAPIToken=")
            ? this.opts.apiToken
            : `PVEAPIToken=${this.opts.apiToken}`;
    }

    private encodeForm(body: any): string {
        const sp = new URLSearchParams();
        for (const [k, v] of Object.entries(body ?? {})) {
            if (v === undefined || v === null) continue;
            if (Array.isArray(v)) for (const item of v) sp.append(k, String(item));
            else if (typeof v === "object") sp.set(k, JSON.stringify(v));
            else sp.set(k, String(v));
        }
        return sp.toString();
    }

    private authHeaders(extra?: Record<string, string | undefined> | undefined): Record<string, string> {
        let h: Record<string, string> = Object.fromEntries(Object.entries(extra ?? {}).filter(([_, v]) => v !== undefined)) as Record<string, string>

        if ("apiToken" in this.opts) {
            h["Authorization"] = this.opts.apiToken?.startsWith("PVEAPIToken=")
                ? this.opts.apiToken
                : `PVEAPIToken=${this.opts.apiToken}`;
            return h;
        }

        if (this.auth.ticket) h["Cookie"] = `PVEAuthCookie=${this.auth.ticket}`;
        if (this.auth.csrf) h["CSRFPreventionToken"] = this.auth.csrf;
        return h;
    }

    /**
     * Typed request function using the `ProxmoxAPI` mapping.
     * - GET/DELETE use `$query`
     * - POST/PUT/PATCH use `$body` (sent as application/x-www-form-urlencoded, matching Proxmox conventions)
     * - Returns `json.data` when present (Proxmox wraps most results in `{ data: ... }`)
     */
    request = async <P extends keyof API, M extends MethodKey<P>>(
        path: P,
        method: M,
        args: Params<P, M>,
        requestInit?: RequestInit,
        _retried = false,
    ): Promise<Ret<P, M>> => {
        const a = args as unknown as AnyArgs;
        let urlPath = String(path);

        if (a.$path) {
            for (const [k, v] of Object.entries(a.$path)) {
                urlPath = urlPath.replace(`{${k}}`, encodeURIComponent(String(v)));
            }
        }

        const unresolvedPathParams = urlPath.match(/\{[^}]+\}/g);
        if (unresolvedPathParams) {
            throw new Error(`Missing path parameters for ${String(path)}: ${unresolvedPathParams.join(", ")}`);
        }

        const url = this.buildUrl(urlPath, a.$query);
        const headers = this.authHeaders(a.$headers);


        const init: RequestInit & { agent?: Agent | undefined } = {
            ...requestInit,
            method: method as string,
            headers: {
                ...requestInit?.headers,
                ...headers,
            },
            agent: this.opts.agent
        };

        if (a.$body !== undefined) {
            if (typeof a.$body === "string" || a.$body instanceof Blob) {
                init.body = a.$body as any;
            } else {
                (init.headers as any)["Content-Type"] = "application/x-www-form-urlencoded";
                init.body = this.encodeForm(a.$body);
            }
        }

        if (!_retried && this.auth.ticket && path !== "/access/ticket" && "session" in this.opts
            && Date.now() - (this.auth.issued ?? Date.now()) > TICKET_RENEW_AFTER_MS) {
            await this.renew().catch(() => undefined);
            Object.assign(init.headers as any, this.authHeaders(a.$headers));
        }
        const res = await this.fetchImpl(url, init);
        if (!res.ok) {
            if (res.status === 401 && !_retried && path !== "/access/ticket") {
                if ("session" in this.opts) {
                    await this.renew();
                    return this.request(path, method, args, requestInit, true);
                }
                if ("username" in this.opts) {
                    await this.login();
                    return this.request(path, method, args, requestInit, true);
                }
            }
            const text = await res.text().catch(() => "");
            throw new Error(`HTTP ${res.status} ${res.statusText}: ${text}`);
        }

        const ct = res.headers.get("content-type") || "";
        if (ct.includes("application/json")) {
            const json = await res.json();
            return (json && Object.prototype.hasOwnProperty.call(json, "data") ? json.data : json) as Ret<P, M>;
        }

        return (await res.text()) as any;
    }

    private getNodeFromUPID(upid: string): string {
        const parts = upid.split(":");
        const node = parts[1];
        if (!node) {
            throw new Error(`Invalid UPID format: '${upid}'`);
        }
        return node;
    }


}

export function createAPI(client: Client): APIClient {
    return (
        {
            access: Access(client),
            cluster: Cluster(client),
            nodes: Nodes(client),
            pools: Pools(client),
            storage: Storage(client),
            version: Version(client)
        }
    ) as const;
}

export type { NodeScopedAPI } from "./api/nodes";
// Endpoint type maps and helpers, e.g. `Ret<"/nodes/{node}/qemu", "GET">[number]` for a VM list entry.
export type {API, ArgsTuple, BodyOf, Booleanish, HttpMethod, MethodKey, Params, PathContext, QueryOf, RequestInput, Ret} from "./api";
export type {AccessAPI} from "./api/access";
export type {ClusterAPI} from "./api/cluster/types";
export type {NodesAPI, Service} from "./api/nodes/types";
export type {PoolsAPI} from "./api/pools";
export type {StorageAPI} from "./api/storage";
export type {VersionAPI} from "./api/version";
export {Display, DisplaySession} from "./helpers/Display";
export type {DisplayConnectionInfo, DisplayOpenOptions, DisplayOptions, DisplayPipe, DisplayTicket} from "./helpers/Display";
export {Terminal, TerminalSession, TerminalState, TERMINAL_SIGN_IN_REFUSED} from "./helpers/Terminal";
export type {SerialPort, TerminalConnectionInfo, TerminalOpenOptions, TerminalOptions, TerminalPipe, TerminalTicket} from "./helpers/Terminal";
export type {GuestLocation, GuestType} from "./helpers/resolveRunningVm";

function parseChallenge(ticket: string): unknown {
    const at = ticket.indexOf("!tfa!");
    if (at < 0) return undefined;
    // The challenge is JSON, possibly followed by a signature; take everything up to the last closing brace.
    const rest = ticket.slice(at + 5);
    const end = rest.lastIndexOf("}");
    if (end < 0) return undefined;
    try { return JSON.parse(rest.slice(0, end + 1)); } catch { return undefined; }
}

import EventEmitter from "node:events";
import type {Client} from "../index";
import WS, {type RawData} from "ws";
import {type GuestLocation, resolveRunningVm} from "./resolveRunningVm";
import {websocketTls} from "./websocketTls";

type VMType = "qemu" | "lxc";

/** A VM serial port `termproxy` can attach to. */
export type SerialPort = "serial0" | "serial1" | "serial2" | "serial3";

export type TerminalOptions = {
    /** The guest's node and type, when known: skips the `/cluster/resources` lookup. */
    location?: GuestLocation;
    /**
     * VM only: the serial port to attach to. Defaults to `serial0`; pass the one the guest's console
     * uses (for `vga: serialN`, that N). Containers have no serial ports and ignore it.
     */
    serial?: SerialPort;
};

/**
 * Why `termproxy` closed the terminal before it said OK: it refused the ticket. With an API token
 * that is the Proxmox VE version: termproxy verifies token-owned tickets only since qemu-server
 * 9.1.7 and pve-container 6.1.3 (it then passes `--vncticket-endpoint`; older versions check the
 * ticket as a password at `/access/ticket`, which tokens fail with "401 authentication failure").
 */
export const TERMINAL_SIGN_IN_REFUSED =
    "Proxmox closed the terminal during sign-in. Check that the account has VM.Console on the guest. " +
    "API tokens need qemu-server 9.1.7 / pve-container 6.1.3 or newer on the node (an up-to-date Proxmox VE 9); " +
    "on older nodes sign in with a user name and password instead.";

type SocketBuildResult = {
    info: TerminalConnectionInfo;
    socket: WS;
};

type SocketFactory = () => Promise<SocketBuildResult>;

export type TerminalTicket = {
    port: number;
    ticket: string;
    upid: string;
    user: string;
};

export type TerminalConnectionInfo = {
    vmid: number;
    node: string;
    type: VMType;
    ticket: TerminalTicket;
    websocketUrl: string;
    authMessage: string;
};

export enum TerminalState {
    START = 1,
    CONNECTING = 2,
    CONNECTED = 3,
    DISCONNECTING = 4,
    DISCONNECTED = 5,
    RECONNECTING = 6,
}

export type TerminalPipe = {
    send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void;
    close(code?: number, data?: string | Buffer): void;
    on(event: "message", listener: (data: Buffer | string) => void): unknown;
    once(event: "close", listener: () => void): unknown;
} & EventEmitter;

export type TerminalOpenOptions = {
    /**
     * Verify the server certificate. Defaults to the client's `agent` (as for API requests), or
     * Node's default (verify) without one. Set `false` only for a trusted self-signed server.
     */
    rejectUnauthorized?: boolean;
    pipeTo?: TerminalPipe;
    reconnect?: boolean;
    reconnectIntervalMs?: number;
    reconnectMaxAttempts?: number;
};

function rawToBuffer(data: RawData): Buffer {
    if (typeof data === "string") return Buffer.from(data);
    if (Buffer.isBuffer(data)) return data;
    if (data instanceof ArrayBuffer) return Buffer.from(data);
    if (Array.isArray(data)) return Buffer.concat(data.map((part) => Buffer.isBuffer(part) ? part : Buffer.from(part)));
    throw new Error(`Unsupported websocket payload type: ${Object.prototype.toString.call(data)}`);
}

export class TerminalSession extends EventEmitter<{
    ready: [];
    data: [Buffer];
    close: [];
    resize: [number, number];
    error: [Error];
    state: [TerminalState, TerminalState];
    reconnect: [number];
}> {
    private socket?: WS;
    private stateValue: TerminalState = TerminalState.START;
    private keepAlive?: NodeJS.Timeout;
    private reconnectTimer?: NodeJS.Timeout;
    private manuallyClosed = false;
    private reconnectAttempts = 0;
    private info?: TerminalConnectionInfo;

    constructor(
        private readonly createSocket: SocketFactory,
        private readonly options: Required<Pick<TerminalOpenOptions, "reconnect" | "reconnectIntervalMs" | "reconnectMaxAttempts">>
    ) {
        super();
        this.bindResizeHandler();
    }

    get state() {
        return this.stateValue;
    }

    get connectionInfo() {
        return this.info;
    }

    async start() {
        await this.connect();
    }

    private bindResizeHandler() {
        this.on("resize", (columns, rows) => {
            if (this.state !== TerminalState.CONNECTED || !this.socket || this.socket.readyState !== WS.OPEN) return;
            this.socket.send(`1:${columns}:${rows}:`);
        });
    }

    private setState(next: TerminalState) {
        const prev = this.stateValue;
        this.stateValue = next;
        this.emit("state", next, prev);
    }

    private clearTimers() {
        if (this.keepAlive) {
            clearInterval(this.keepAlive);
            this.keepAlive = undefined;
        }
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = undefined;
        }
    }

    private async connect() {
        try {
            const {socket, info} = await this.createSocket();
            this.socket = socket;
            this.info = info;
            this.bindSocket(socket, info);
        } catch (error) {
            const err = error instanceof Error ? error : new Error(String(error));
            this.emit("error", err);
            this.scheduleReconnect();
        }
    }

    private bindSocket(socket: WS, info: TerminalConnectionInfo) {
        socket.on("open", () => {
            this.setState(TerminalState.CONNECTING);
            socket.send(info.authMessage);

            this.keepAlive = setInterval(() => {
                if (socket.readyState === WS.OPEN) {
                    socket.send("2");
                }
            }, 30_000);
        });

        socket.on("message", (raw) => {
            const data = rawToBuffer(raw);

            if (this.state === TerminalState.CONNECTING) {
                if (data.length >= 2 && data[0] === 79 && data[1] === 75) {
                    this.reconnectAttempts = 0;
                    this.setState(TerminalState.CONNECTED);
                    this.emit("ready");
                    const rest = data.subarray(2);
                    if (rest.length) this.emit("data", rest);
                } else {
                    socket.close();
                }
                return;
            }

            if (this.state === TerminalState.CONNECTED) {
                this.emit("data", data);
            }
        });

        socket.on("close", () => {
            this.clearTimers();
            // Closed after the sign-in was sent and before termproxy said OK: the ticket was refused.
            // Trying again would only be refused again (every reconnect interval, forever by default).
            const refused = this.state === TerminalState.CONNECTING && !this.manuallyClosed;
            if (refused) this.emit("error", new Error(TERMINAL_SIGN_IN_REFUSED));
            this.emit("close");

            if (this.manuallyClosed || refused) {
                this.setState(TerminalState.DISCONNECTED);
                return;
            }
            this.scheduleReconnect();
        });

        socket.on("error", (error) => {
            const err = error instanceof Error ? error : new Error(String(error));
            this.emit("error", err);
        });
    }

    private scheduleReconnect() {
        if (!this.options.reconnect) {
            this.setState(TerminalState.DISCONNECTED);
            return;
        }

        if (this.reconnectAttempts >= this.options.reconnectMaxAttempts) {
            this.setState(TerminalState.DISCONNECTED);
            return;
        }

        this.reconnectAttempts += 1;
        this.setState(TerminalState.RECONNECTING);
        this.emit("reconnect", this.reconnectAttempts);

        this.reconnectTimer = setTimeout(() => {
            void this.connect();
        }, this.options.reconnectIntervalMs);
    }

    write(data: string): boolean {
        if (this.state !== TerminalState.CONNECTED || !this.socket || this.socket.readyState !== WS.OPEN) {
            return false;
        }
        this.socket.send(`0:${Buffer.byteLength(data, "utf8")}:${data}`);
        return true;
    }

    close(code?: number, reason?: string | Buffer) {
        this.manuallyClosed = true;
        this.setState(TerminalState.DISCONNECTING);
        this.clearTimers();
        if (this.socket && (this.socket.readyState === WS.OPEN || this.socket.readyState === WS.CONNECTING)) {
            this.socket.close(code, typeof reason === "string" ? reason : reason?.toString("utf8"));
        } else {
            this.setState(TerminalState.DISCONNECTED);
        }
    }

    pipe<T extends TerminalPipe>(target: T): T {
        this.on("data", (data) => target.send(data));
        target.on("message", (data) => {
            const text = Buffer.isBuffer(data) ? data.toString("utf8") : data;
            this.write(text);
        });
        target.once("close", () => this.close());
        this.once("close", () => target.close());
        return target;
    }
}

export class Terminal {
    private cachedTicket?: TerminalTicket;

    constructor(
        private readonly vmid: string | number,
        private readonly client: Client,
        private readonly options: TerminalOptions = {}
    ) {
    }

    get ticket() {
        return this.cachedTicket;
    }

    async createTicket(): Promise<TerminalTicket> {
        const vm = await this.getRunningVm();
        const requestBody = vm.type === "qemu"
            ? {serial: this.options.serial ?? "serial0"}
            : undefined;
        const ticket = await this.client.request(
            `/nodes/{node}/${vm.type}/{vmid}/termproxy`,
            "POST",
            {
                $path: {
                    node: vm.node,
                    vmid: vm.vmid,
                },
                // QEMU termproxy needs the guest serial console selector or it can attach to the wrong console and stall.
                ...(requestBody ? {$body: requestBody} : {}),
            } as any
        );
        this.cachedTicket = ticket as TerminalTicket;
        return this.cachedTicket;
    }

    async getConnectionInfo(): Promise<TerminalConnectionInfo> {
        const vm = await this.getRunningVm();
        const ticket = this.cachedTicket ?? (await this.createTicket());
        const websocketPath = `/nodes/${encodeURIComponent(vm.node)}/${vm.type}/${encodeURIComponent(vm.vmid.toString())}/vncwebsocket`;
        const httpUrl = this.client.url(websocketPath, {
            port: ticket.port,
            vncticket: ticket.ticket,
        });
        const wsUrl = new URL(httpUrl);
        wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";

        return {
            vmid: vm.vmid,
            node: vm.node,
            type: vm.type,
            ticket,
            websocketUrl: wsUrl.toString(),
            authMessage: `${ticket.user}:${ticket.ticket}\n`,
        };
    }

    async open(options: TerminalOpenOptions = {}): Promise<TerminalSession> {
        const session = new TerminalSession(
            async () => {
                const info = await this.getConnectionInfo();
                const wsUrl = new URL(info.websocketUrl);
                const originProtocol = wsUrl.protocol === "wss:" ? "https:" : "http:";
                const headers: Record<string, string> = {Origin: `${originProtocol}//${wsUrl.host}`};

                const cookie = this.client.sessionCookie();
                if (cookie) headers.Cookie = cookie;
                const token = this.client.tokenAuthorizationHeader();
                if (token) headers.Authorization = token;
                if (!headers.Cookie && !headers.Authorization) {
                    throw new Error("Missing websocket authentication (session cookie or API token). Did you call login()?");
                }

                const socket = new WS(info.websocketUrl, {
                    headers,
                    ...websocketTls(this.client, info.websocketUrl, options.rejectUnauthorized),
                });

                return {info, socket};
            },
            {
                reconnect: options.reconnect ?? true,
                reconnectIntervalMs: Math.max(250, options.reconnectIntervalMs ?? 1500),
                reconnectMaxAttempts: options.reconnectMaxAttempts ?? Number.POSITIVE_INFINITY,
            }
        );

        if (options.pipeTo) {
            session.pipe(options.pipeTo);
        }

        await session.start();
        return session;
    }

    private getRunningVm() {
        return resolveRunningVm(this.client, this.vmid, "terminal", this.options.location);
    }
}

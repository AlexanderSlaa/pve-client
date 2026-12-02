import {EventEmitter} from "node:events";
import {Agent} from "node:https";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";

/** Every websocket the helpers open: its URL and options. Nothing connects. */
const opened = vi.hoisted(() => [] as { url: string; options: Record<string, any>; socket: any }[]);

vi.mock("ws", async () => {
    const {EventEmitter} = await import("node:events");
    class FakeSocket extends EventEmitter {
        static readonly CONNECTING = 0;
        static readonly OPEN = 1;
        readyState = 0;
        sent: unknown[] = [];
        constructor(url: string, options: Record<string, any>) {
            super();
            opened.push({url, options, socket: this});
        }
        send(data: unknown) { this.sent.push(data); }
        close() { this.readyState = 3; this.emit("close"); }
    }
    return {default: FakeSocket};
});

import {Client, TERMINAL_SIGN_IN_REFUSED, TerminalSession, TerminalState} from "../index";
import {websocketTls} from "./websocketTls";

const running = (client: Client, extra: (path: string, init: any) => unknown = () => undefined) =>
    vi.spyOn(client, "request").mockImplementation(async (path, _method, init) => {
        const p = String(path);
        if (p.endsWith("/status/current")) return {status: "running"} as never;
        if (p.endsWith("/vncproxy")) return {cert: "c", port: 5900, ticket: "PVEVNC:t", upid: "u", user: "root@pam!vmm"} as never;
        if (p.endsWith("/termproxy")) return {port: 5901, ticket: "PVEVNC:term", upid: "u", user: "root@pam!vmm"} as never;
        const answer = extra(p, init);
        if (answer !== undefined) return answer as never;
        throw new Error(`Unexpected request in test: ${p}`);
    });

describe("console helpers", () => {
    beforeEach(() => { opened.length = 0; });
    afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

    it("open a token terminal on the serial port asked for, at a known location, without the cluster lookup", async () => {
        const client = new Client({baseUrl: "https://pve.local:8006", apiToken: "root@pam!vmm=secret", fetch: vi.fn()});
        running(client);
        const terminal = client.helpers.terminal(101, {location: {node: "pve2", type: "qemu"}, serial: "serial1"});
        await terminal.open({reconnect: false});

        expect(client.request).toHaveBeenCalledWith("/nodes/{node}/qemu/{vmid}/termproxy", "POST", expect.objectContaining({$path: {node: "pve2", vmid: 101}, $body: {serial: "serial1"}}));
        expect(client.request).not.toHaveBeenCalledWith("/cluster/resources", expect.anything(), expect.anything());
        expect(opened[0]!.url).toContain("/nodes/pve2/qemu/101/vncwebsocket");
        expect(opened[0]!.options.headers).toMatchObject({Authorization: "PVEAPIToken=root@pam!vmm=secret", Origin: "https://pve.local:8006"});
        expect(opened[0]!.options.headers.Cookie).toBeUndefined();
        // Signs in as the token that owns the ticket.
        opened[0]!.socket.readyState = 1;
        opened[0]!.socket.emit("open");
        expect(opened[0]!.socket.sent[0]).toBe("root@pam!vmm:PVEVNC:term\n");
    });

    it("open a container console without a serial port, and a display at a known location", async () => {
        const client = new Client({baseUrl: "https://pve.local", apiToken: "root@pam!vmm=secret", fetch: vi.fn()});
        running(client);
        await client.helpers.terminal(200, {location: {node: "pve1", type: "lxc"}, serial: "serial1"}).createTicket();
        expect(client.request).toHaveBeenCalledWith("/nodes/{node}/lxc/{vmid}/termproxy", "POST", expect.not.objectContaining({$body: expect.anything()}));

        await client.helpers.display(101, {location: {node: "pve1", type: "qemu"}}).open();
        expect(opened[opened.length - 1]!.url).toContain("/nodes/pve1/qemu/101/vncwebsocket");
        expect(client.request).not.toHaveBeenCalledWith("/cluster/resources", expect.anything(), expect.anything());
    });

    it("refuse a stopped guest at a known location", async () => {
        const client = new Client({baseUrl: "https://pve.local", apiToken: "t", fetch: vi.fn()});
        vi.spyOn(client, "request").mockResolvedValue({status: "stopped"} as never);
        await expect(client.helpers.display(101, {location: {node: "pve1", type: "qemu"}}).createTicket()).rejects.toThrow("Virtual machine 101 is not running.");
    });

    it("verify TLS like the client: its agent, else Node's default; an explicit choice wins", async () => {
        const agent = new Agent({rejectUnauthorized: false});
        const withAgent = new Client({baseUrl: "https://pve.local", apiToken: "t", fetch: vi.fn(), agent});
        const plain = new Client({baseUrl: "https://pve.local", apiToken: "t", fetch: vi.fn()});
        expect(websocketTls(withAgent, "wss://pve.local/x")).toEqual({agent});
        expect(websocketTls(plain, "wss://pve.local/x")).toEqual({});
        expect(websocketTls(plain, "wss://pve.local/x", false)).toEqual({rejectUnauthorized: false});
        expect(websocketTls(withAgent, "wss://pve.local/x", true)).toEqual({agent, rejectUnauthorized: true});
        // An https agent cannot carry plain ws:.
        expect(websocketTls(withAgent, "ws://pve.local/x")).toEqual({});

        running(plain);
        await plain.helpers.display(101, {location: {node: "pve1", type: "qemu"}}).open();
        expect(opened[opened.length - 1]!.options.rejectUnauthorized).toBeUndefined();
    });

    it("stop, and say why, when termproxy refuses the sign-in", async () => {
        vi.useFakeTimers();
        const sockets: EventEmitter[] = [];
        const factory = vi.fn(async () => {
            const socket = Object.assign(new EventEmitter(), {readyState: 1, send: vi.fn(), close: vi.fn()});
            sockets.push(socket);
            return {socket: socket as any, info: {vmid: 101, node: "pve1", type: "qemu" as const, ticket: {port: 1, ticket: "t", upid: "u", user: "u"}, websocketUrl: "wss://x", authMessage: "u:t\n"}};
        });
        const session = new TerminalSession(factory, {reconnect: true, reconnectIntervalMs: 250, reconnectMaxAttempts: Number.POSITIVE_INFINITY});
        const errors: Error[] = [];
        session.on("error", (error) => errors.push(error));
        await session.start();
        sockets[0]!.emit("open");
        expect(session.state).toBe(TerminalState.CONNECTING);
        sockets[0]!.emit("close");

        expect(errors.map((e) => e.message)).toEqual([TERMINAL_SIGN_IN_REFUSED]);
        expect(session.state).toBe(TerminalState.DISCONNECTED);
        await vi.advanceTimersByTimeAsync(5000);
        expect(factory).toHaveBeenCalledTimes(1);
    });

    it("still reconnect after a session that had signed in drops", async () => {
        vi.useFakeTimers();
        const sockets: EventEmitter[] = [];
        const factory = vi.fn(async () => {
            const socket = Object.assign(new EventEmitter(), {readyState: 1, send: vi.fn(), close: vi.fn()});
            sockets.push(socket);
            return {socket: socket as any, info: {vmid: 101, node: "pve1", type: "qemu" as const, ticket: {port: 1, ticket: "t", upid: "u", user: "u"}, websocketUrl: "wss://x", authMessage: "u:t\n"}};
        });
        const session = new TerminalSession(factory, {reconnect: true, reconnectIntervalMs: 250, reconnectMaxAttempts: 3});
        session.on("error", () => undefined);
        await session.start();
        sockets[0]!.emit("open");
        sockets[0]!.emit("message", Buffer.from("OK"));
        expect(session.state).toBe(TerminalState.CONNECTED);
        sockets[0]!.emit("close");
        await vi.advanceTimersByTimeAsync(300);
        expect(factory).toHaveBeenCalledTimes(2);
        session.close();
    });
});

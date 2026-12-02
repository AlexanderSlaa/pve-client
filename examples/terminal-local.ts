import {Agent} from "node:https";
import {Client} from "../src";

function requireEnv(name: string): string {
    const value = process.env[name]?.trim();
    if (!value) throw new Error(`Missing required environment variable: ${name}`);
    return value;
}

// An API token, or a user name and password. A token needs qemu-server 9.1.7 / pve-container 6.1.3 or newer on the node.
const token = process.env["PVE_API_TOKEN"]?.trim();
const client = new Client({
    baseUrl: requireEnv("PVE_BASE_URL"),
    ...(token
        ? {apiToken: token}
        : {username: requireEnv("PVE_USERNAME"), password: requireEnv("PVE_PASSWORD"), realm: process.env["PVE_REALM"]?.trim() || "pam"}),
    // Self-signed lab certificate: the console websocket follows this agent too.
    agent: new Agent({rejectUnauthorized: false}),
});

async function main() {
    const vmid = process.argv[2] ?? process.env.PVE_VMID;
    if (!vmid) throw new Error("Provide VMID as first argument or set PVE_VMID in .env");

    if (!token) await client.login();

    const serial = process.env["PVE_SERIAL"]?.trim() as "serial0" | "serial1" | "serial2" | "serial3" | undefined;
    const terminal = client.helpers.terminal(vmid, serial ? {serial} : {});
    const info = await terminal.getConnectionInfo();
    const session = await terminal.open();

    const onResize = () => {
        const cols = process.stdout.columns ?? 80;
        const rows = process.stdout.rows ?? 24;
        session.emit("resize", cols, rows);
    };

    const onInput = (chunk: Buffer) => {
        // Ctrl-] exits local bridge.
        if (chunk.length === 1 && chunk[0] === 0x1d) {
            session.close();
            return;
        }
        session.write(chunk.toString("utf8"));
    };

    const cleanup = () => {
        process.stdout.off("resize", onResize);
        process.stdin.off("data", onInput);
        if (process.stdin.isTTY) process.stdin.setRawMode(false);
        process.stdin.pause();
    };

    session.on("ready", () => {
        process.stdout.write(
            `Connected to ${info.type.toUpperCase()} ${info.vmid} on ${info.node}. Press Ctrl-] to exit.\n`
        );
        if (process.stdin.isTTY) process.stdin.setRawMode(true);
        process.stdin.resume();
        process.stdout.on("resize", onResize);
        process.stdin.on("data", onInput);
        onResize();
    });

    session.on("data", (data) => {
        process.stdout.write(data);
    });

    session.on("error", (error) => {
        process.stderr.write(`\nTerminal error: ${String(error)}\n`);
    });

    session.on("close", () => {
        cleanup();
        process.stdout.write("\nTerminal closed.\n");
    });

    process.on("SIGINT", () => {
        session.close();
        cleanup();
        process.exit(130);
    });
}

main().catch((error) => {
    process.stderr.write(`${String(error)}\n`);
    process.exit(1);
});

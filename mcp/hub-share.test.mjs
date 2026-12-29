import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import assert from "node:assert/strict";

const require = createRequire(import.meta.url);
const { WebSocket } = require("ws");

const PORT = 19527;
const HOST = "127.0.0.1";

function startMcp() {
  const child = spawn(process.execPath, ["dist/server.cjs"], {
    cwd: new URL(".", import.meta.url),
    env: {
      ...process.env,
      CHROME_MCP_WS_PORT: String(PORT),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stderr.setEncoding("utf8");
  child.stdout.setEncoding("utf8");
  child.logs = "";
  child.stderr.on("data", (chunk) => {
    child.logs += chunk;
  });
  return child;
}

function readJsonLines(stream) {
  let buffer = "";
  const pending = [];
  const waiters = [];

  stream.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      const waiter = waiters.shift();
      if (waiter) waiter.resolve(message);
      else pending.push(message);
    }
  });

  return {
    next() {
      if (pending.length) return Promise.resolve(pending.shift());
      return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
    },
  };
}

async function rpc(child, reader, id, method, params) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  while (true) {
    const message = await Promise.race([
      reader.next(),
      delay(5000, null, { ref: false }).then(() => {
        throw new Error(`timeout waiting for ${method} on pid ${child.pid}`);
      }),
    ]);
    if (message.id === id) return message;
  }
}

async function initialize(child, reader) {
  const result = await rpc(child, reader, 1, "initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "hub-share-test", version: "0" },
  });
  child.stdin.write(
    `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
  );
  return result;
}

async function ping(child, reader, id) {
  return rpc(child, reader, id, "tools/call", {
    name: "ping",
    arguments: {},
  });
}

async function waitForHub() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const res = await fetch(`http://${HOST}:${PORT}/hub`);
      if (res.ok) return res.json();
    } catch {
      /* retry */
    }
    await delay(50);
  }
  throw new Error("hub did not start");
}

function connectFakeExtension() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${HOST}:${PORT}`);
    ws.on("open", () => {
      ws.send(JSON.stringify({ type: "_hello", role: "extension" }));
      resolve(ws);
    });
    ws.on("error", reject);
    ws.on("message", (raw) => {
      const message = JSON.parse(raw.toString());
      if (!message.requestId || !message.type) return;
      ws.send(
        JSON.stringify({
          requestId: message.requestId,
          success: true,
          data: message.type === "ping" ? "pong" : { ok: true, type: message.type },
        }),
      );
    });
  });
}

async function stop(child) {
  if (!child || child.exitCode != null) return;
  child.kill("SIGTERM");
  await Promise.race([once(child, "exit"), delay(1000, null, { ref: false })]);
  if (child.exitCode == null) child.kill("SIGKILL");
}

test("second MCP joins hub instead of killing the first", async (t) => {
  const hub = startMcp();
  t.after(() => stop(hub));
  const hubReader = readJsonLines(hub.stdout);
  await waitForHub();
  await initialize(hub, hubReader);

  const extension = await connectFakeExtension();
  t.after(() => extension.close());

  const client = startMcp();
  t.after(() => stop(client));
  const clientReader = readJsonLines(client.stdout);
  await delay(200);
  await initialize(client, clientReader);

  assert.equal(hub.exitCode, null, `hub exited: ${hub.logs}`);
  assert.match(client.logs, /joining as client|Joined hub/);

  const hubInfo = await waitForHub();
  assert.equal(hubInfo.role, "hub");
  assert.equal(hubInfo.pid, hub.pid);
  assert.equal(hubInfo.clients, 1);
  assert.equal(hubInfo.extensionConnected, true);

  const hubPing = await ping(hub, hubReader, 2);
  const clientPing = await ping(client, clientReader, 2);
  assert.equal(hubPing.result.content[0].text.includes("pong"), true);
  assert.equal(clientPing.result.content[0].text.includes("pong"), true);

  const browserClient = new WebSocket(`ws://${HOST}:${PORT}/mcp-client`, {
    origin: "https://example.com",
  });
  const [error] = await once(browserClient, "error");
  assert.match(error.message, /401/);

  await stop(hub);
  let nextHub;
  for (let i = 0; i < 60; i += 1) {
    await delay(50);
    nextHub = await waitForHub();
    if (nextHub.pid === client.pid) break;
  }
  assert.equal(nextHub.pid, client.pid, client.logs);

  const nextExtension = await connectFakeExtension();
  t.after(() => nextExtension.close());
  const nextPing = await ping(client, clientReader, 3);
  assert.equal(nextPing.result.content[0].text.includes("pong"), true);
});

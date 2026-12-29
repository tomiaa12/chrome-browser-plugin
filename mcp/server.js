#!/usr/bin/env node
// Cursor stdio MCP ↔ WebSocket ↔ Chrome 插件
// stdout 留给 MCP 协议，日志走 stderr（Cursor 会显示为 [error]，属正常）

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebSocketServer, WebSocket } from "ws";
import * as z from "zod";

/** 将 FILE:/abs/path 展开为 data URL / 纯 base64，供扩展侧展示图片 */
async function resolveLocalFileFields(args, keys) {
  if (!args || typeof args !== "object") return args;
  const out = { ...args };
  for (const key of keys) {
    const value = out[key];
    if (typeof value !== "string") continue;
    const m = value.match(/^FILE:(.+)$/);
    if (!m) continue;
    const filePath = m[1].trim();
    try {
      const buf = await readFile(filePath);
      const isJpeg = buf[0] === 0xff && buf[1] === 0xd8;
      const isPng = buf[0] === 0x89 && buf[1] === 0x50;
      const mime = isJpeg ? "image/jpeg" : isPng ? "image/png" : "application/octet-stream";
      // 若原文件内容已是 data URL / 纯文本 base64，直接透传
      const asText = buf.toString("utf8");
      if (asText.startsWith("data:image/") || /^[A-Za-z0-9+/=\s]+$/.test(asText.slice(0, 80))) {
        out[key] = asText.trim();
      } else {
        out[key] = `data:${mime};base64,${buf.toString("base64")}`;
      }
      log(`Expanded ${key} from FILE:${filePath} (${buf.length} bytes)`);
    } catch (e) {
      log(`Failed to expand FILE for ${key}:`, e?.message || e);
    }
  }
  return out;
}

const WS_HOST = process.env.CHROME_MCP_WS_HOST || "127.0.0.1";
const WS_PORT = Number(process.env.CHROME_MCP_WS_PORT || 9527);
const REQUEST_TIMEOUT_MS = Number(process.env.CHROME_MCP_TIMEOUT_MS || 30000);
const MCP_NAME = "chrome-browser-plugin";
const HUB_PATH = "/hub";
const CLIENT_PATH = "/mcp-client";
const HUB_PROBE_TIMEOUT_MS = 800;
const BRIDGE_RETRY_MS = 300;

function readPackageJsonVersion(filePath) {
  try {
    const version = JSON.parse(readFileSync(filePath, "utf8")).version;
    return typeof version === "string" && version ? version : "";
  } catch (_) {
    return "";
  }
}

/** 每次调用实时读当前 npm 包 package.json，不缓存启动时的值 */
function readMcpVersion() {
  const candidates = [];
  const seen = new Set();
  const add = (p) => {
    if (!p || seen.has(p)) return;
    seen.add(p);
    candidates.push(p);
  };

  // 1) 从运行入口 / cwd 解析本包 package.json（npx 场景最稳）
  for (const base of [
    typeof process.argv[1] === "string" ? process.argv[1] : "",
    join(process.cwd(), "package.json"),
  ]) {
    if (!base) continue;
    try {
      add(createRequire(base).resolve(`${MCP_NAME}/package.json`));
    } catch (_) {
      /* try next */
    }
  }

  // 2) 相对入口目录（源码 ESM / dist/server.cjs）
  const dirs = [];
  const metaUrl = import.meta.url;
  if (typeof metaUrl === "string" && metaUrl) {
    try {
      dirs.push(dirname(fileURLToPath(metaUrl)));
    } catch (_) {
      /* CJS 打包后 import.meta.url 可能不可用 */
    }
  }
  if (typeof process.argv[1] === "string" && process.argv[1]) {
    dirs.push(dirname(process.argv[1]));
  }
  for (const here of dirs) {
    add(join(here, "package.json"));
    add(join(here, "..", "package.json"));
  }

  for (const candidate of candidates) {
    const version = readPackageJsonVersion(candidate);
    if (version) return version;
  }

  // 3) esbuild define 注入的构建期版本（仅回退）
  try {
    // eslint-disable-next-line no-undef
    const built = __MCP_PKG_VERSION__;
    if (typeof built === "string" && built) return built;
  } catch (_) {
    /* 源码直接跑、未 define 时忽略 */
  }
  return "0.0.0";
}

/** @type {WebSocket | null} */
let extensionSocket = null;

/** @type {WebSocket | null} */
let hubSocket = null;

/** @type {"hub" | "client" | null} */
let bridgeMode = null;

/** @type {import("node:http").Server | null} */
let activeHttpServer = null;

/** @type {WebSocketServer | null} */
let activeWss = null;

/** @type {Set<WebSocket>} */
const hubClients = new Set();

/** 待插件回包的 requestId → Promise */
const pendingRequests = new Map();

/** hub 转发给扩展的 requestId → 来源客户端 */
const hubForwarded = new Map();

let shuttingDown = false;
let bridgeStarting = false;
/** @type {ReturnType<typeof setTimeout> | null} */
let bridgeRetryTimer = null;

// 必须写 stderr，不能污染 stdout
function log(...args) {
  console.error("[chrome-browser-plugin]", ...args);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extensionConnected() {
  return Boolean(extensionSocket && extensionSocket.readyState === WebSocket.OPEN);
}

function hubClientConnected() {
  return Boolean(hubSocket && hubSocket.readyState === WebSocket.OPEN);
}

function rejectAllPending(reason) {
  for (const [, pending] of pendingRequests) {
    clearTimeout(pending.timer);
    pending.reject(new Error(reason));
  }
  pendingRequests.clear();
}

function rejectAllForwarded(reason) {
  for (const [hubRequestId, forwarded] of hubForwarded) {
    clearTimeout(forwarded.timer);
    try {
      forwarded.client.send(
        JSON.stringify({
          requestId: forwarded.clientRequestId,
          success: false,
          data: { error: reason },
        }),
      );
    } catch (_) {
      /* ignore */
    }
    hubForwarded.delete(hubRequestId);
  }
}

function closeHubSocket() {
  if (!hubSocket) return;
  try {
    hubSocket.terminate();
  } catch (_) {
    /* ignore */
  }
  hubSocket = null;
}

function closeWebSocketServer() {
  const wss = activeWss;
  const httpServer = activeHttpServer;
  activeWss = null;
  activeHttpServer = null;
  hubClients.clear();
  rejectAllForwarded("MCP hub shutting down");

  if (wss) {
    try {
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch (_) {
          /* ignore */
        }
      }
      wss.close();
    } catch (_) {
      /* ignore */
    }
  }

  if (httpServer) {
    try {
      httpServer.close();
      httpServer.closeAllConnections?.();
    } catch (_) {
      /* ignore */
    }
  }

  if (extensionSocket) {
    try {
      extensionSocket.terminate();
    } catch (_) {
      /* ignore */
    }
    extensionSocket = null;
  }

  closeHubSocket();
  bridgeMode = null;
}

/** Cursor 重启 MCP 时先关旧进程再起新进程；必须释放 9527，否则新实例 EADDRINUSE */
function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`Shutting down (${reason})`);
  if (bridgeRetryTimer) {
    clearTimeout(bridgeRetryTimer);
    bridgeRetryTimer = null;
  }
  closeWebSocketServer();
  rejectAllPending(`MCP shutting down: ${reason}`);
  // 给 close 一点时间，再退出
  setTimeout(() => process.exit(0), 50).unref?.();
}

/** 查出占用 TCP 监听端口的 PID（不含自己） */
function listListenPids(port) {
  const myPid = process.pid;
  try {
    if (process.platform === "win32") {
      const out = execFileSync("netstat", ["-ano", "-p", "TCP"], {
        encoding: "utf8",
      });
      const pids = new Set();
      const portRe = new RegExp(`:${port}(?:\\s|$)`);
      for (const line of out.split(/\r?\n/)) {
        if (!/LISTENING/i.test(line) || !portRe.test(line)) continue;
        const parts = line.trim().split(/\s+/);
        const pid = Number(parts[parts.length - 1]);
        if (pid && pid !== myPid) pids.add(pid);
      }
      return [...pids];
    }

    const out = execFileSync(
      "lsof",
      ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"],
      { encoding: "utf8" },
    );
    return [
      ...new Set(
        out
          .split(/\n/)
          .map((s) => Number(s.trim()))
          .filter((pid) => pid && pid !== myPid),
      ),
    ];
  } catch {
    return [];
  }
}

function killPid(pid, force) {
  if (process.platform === "win32") {
    execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
    });
    return;
  }
  process.kill(pid, force ? "SIGKILL" : "SIGTERM");
}

function isOwnMcpProcess(pid) {
  try {
    const command =
      process.platform === "win32"
        ? execFileSync(
            "powershell",
            [
              "-NoProfile",
              "-Command",
              `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
            ],
            { encoding: "utf8" },
          )
        : execFileSync("ps", ["-p", String(pid), "-o", "command="], {
            encoding: "utf8",
          });
    return command.includes(MCP_NAME);
  } catch {
    return false;
  }
}

/** 端口被旧版或僵死的本插件进程占用时结束它，完成后回调（先 SIGTERM，仍占则 SIGKILL） */
function freeListenPort(port, done) {
  const pids = listListenPids(port).filter(isOwnMcpProcess);
  if (pids.length === 0) {
    log(`Port ${port} in use, but no other ${MCP_NAME} process to reclaim`);
    done();
    return;
  }

  for (const pid of pids) {
    try {
      killPid(pid, false);
      log(`Sent SIGTERM to pid ${pid} holding port ${port}`);
    } catch (error) {
      log(`Failed to signal pid ${pid}:`, error?.message || String(error));
    }
  }

  setTimeout(() => {
    for (const pid of listListenPids(port)) {
      if (!pids.includes(pid)) continue;
      try {
        killPid(pid, true);
        log(`Force-killed pid ${pid} still holding port ${port}`);
      } catch (error) {
        log(`Failed to kill pid ${pid}:`, error?.message || String(error));
      }
    }
    done();
  }, 250);
}

function hubInfo() {
  return {
    name: MCP_NAME,
    role: "hub",
    version: readMcpVersion(),
    pid: process.pid,
    extensionConnected: extensionConnected(),
    clients: hubClients.size,
  };
}

async function probeHub() {
  try {
    const res = await fetch(`http://${WS_HOST}:${WS_PORT}${HUB_PATH}`, {
      signal: AbortSignal.timeout(HUB_PROBE_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data?.name === MCP_NAME && data?.role === "hub") return data;
    return null;
  } catch {
    return null;
  }
}

async function waitForHub(attempts = 8) {
  for (let i = 0; i < attempts; i += 1) {
    const hub = await probeHub();
    if (hub) return hub;
    await sleep(50);
  }
  return null;
}

function scheduleBridgeRestart(delayMs = BRIDGE_RETRY_MS) {
  if (shuttingDown || bridgeRetryTimer) return;
  bridgeRetryTimer = setTimeout(() => {
    bridgeRetryTimer = null;
    startBridge().catch((error) => {
      log("Bridge restart failed:", error?.message || String(error));
      scheduleBridgeRestart(Math.min(delayMs * 2, 10000));
    });
  }, delayMs);
}

function resolvePendingResponse(message) {
  const { requestId, success, data } = message;
  if (!requestId || !pendingRequests.has(requestId)) {
    return false;
  }

  const pending = pendingRequests.get(requestId);
  pendingRequests.delete(requestId);
  clearTimeout(pending.timer);

  if (success) {
    pending.resolve(data);
  } else {
    const errorMessage =
      data && typeof data.error === "string"
        ? data.error
        : "Chrome extension returned an error";
    pending.reject(new Error(errorMessage));
  }
  return true;
}

function attachHeartbeat(ws) {
  const heartbeatTimer = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "_heartbeat" }));
    }
  }, 20000);
  ws.on("close", () => clearInterval(heartbeatTimer));
  return heartbeatTimer;
}

function attachExtension(ws) {
  if (extensionSocket && extensionSocket.readyState === WebSocket.OPEN) {
    log("Replacing previous Chrome extension connection");
    extensionSocket.close();
  }

  extensionSocket = ws;
  log("Chrome extension connected");
  attachHeartbeat(ws);

  ws.on("message", (raw) => {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch (error) {
      log("Invalid JSON from extension:", error?.message || String(error));
      return;
    }

    if (message.type === "_heartbeat" || message.type === "_hello") {
      return;
    }

    const { requestId, success, data } = message;
    if (requestId && hubForwarded.has(requestId)) {
      const forwarded = hubForwarded.get(requestId);
      hubForwarded.delete(requestId);
      clearTimeout(forwarded.timer);
      try {
        forwarded.client.send(
          JSON.stringify({
            requestId: forwarded.clientRequestId,
            success,
            data,
          }),
        );
      } catch (error) {
        log("Failed to reply hub client:", error?.message || String(error));
      }
      return;
    }

    resolvePendingResponse(message);
  });

  ws.on("close", () => {
    if (extensionSocket === ws) {
      extensionSocket = null;
      log("Chrome extension disconnected");
      rejectAllForwarded(
        "Chrome extension is not connected. Load the extension in Chrome and ensure it can reach ws://127.0.0.1:9527",
      );
    }
  });

  ws.on("error", (error) => {
    log("WebSocket client error:", error?.message || String(error));
  });
}

function attachHubClient(ws) {
  hubClients.add(ws);
  log(`Hub client connected (${hubClients.size})`);
  attachHeartbeat(ws);
  try {
    ws.send(
      JSON.stringify({
        type: "_hello_ack",
        role: "hub",
        extensionConnected: extensionConnected(),
        clients: hubClients.size,
      }),
    );
  } catch (_) {
    /* ignore */
  }

  ws.on("message", (raw) => {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch (error) {
      log("Invalid JSON from hub client:", error?.message || String(error));
      return;
    }

    if (message.type === "_heartbeat" || message.type === "_hello") {
      return;
    }

    const { requestId, type, payload } = message;
    if (!requestId || !type) return;

    if (!extensionConnected()) {
      ws.send(
        JSON.stringify({
          requestId,
          success: false,
          data: {
            error:
              "Chrome extension is not connected. Load the extension in Chrome and ensure it can reach ws://127.0.0.1:9527",
          },
        }),
      );
      return;
    }

    const hubRequestId = crypto.randomUUID();
    const timeoutMs = Number(message.timeoutMs) || REQUEST_TIMEOUT_MS;
    const timer = setTimeout(() => {
      hubForwarded.delete(hubRequestId);
      try {
        ws.send(
          JSON.stringify({
            requestId,
            success: false,
            data: { error: `Request timed out after ${timeoutMs}ms: ${type}` },
          }),
        );
      } catch (_) {
        /* ignore */
      }
    }, timeoutMs);

    hubForwarded.set(hubRequestId, {
      client: ws,
      clientRequestId: requestId,
      timer,
    });
    extensionSocket.send(
      JSON.stringify({
        requestId: hubRequestId,
        type,
        payload: payload || {},
      }),
    );
  });

  ws.on("close", () => {
    hubClients.delete(ws);
    for (const [hubRequestId, forwarded] of hubForwarded) {
      if (forwarded.client === ws) {
        clearTimeout(forwarded.timer);
        hubForwarded.delete(hubRequestId);
      }
    }
    log(`Hub client disconnected (${hubClients.size})`);
  });

  ws.on("error", (error) => {
    log("Hub client socket error:", error?.message || String(error));
  });
}

function startHubServer(retryLeft = 3) {
  if (shuttingDown) return Promise.resolve();

  return new Promise((resolve, reject) => {

  const httpServer = createServer((req, res) => {
    const pathname = new URL(req.url || "/", `http://${WS_HOST}`).pathname;
    if (req.method === "GET" && pathname === HUB_PATH) {
      const body = JSON.stringify(hubInfo());
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({
    server: httpServer,
    // 浏览器发起的连接带 Origin，不能让网页借 /mcp-client 操控扩展
    verifyClient: ({ req }) => {
      const pathname = new URL(req.url || "/", `http://${WS_HOST}`).pathname;
      return pathname !== CLIENT_PATH || !req.headers.origin;
    },
  });
  wss.on("error", () => {});
  activeHttpServer = httpServer;
  activeWss = wss;

  wss.on("connection", (ws, req) => {
    const pathname = new URL(req.url || "/", `http://${WS_HOST}`).pathname;
    if (pathname === CLIENT_PATH) {
      attachHubClient(ws);
      return;
    }
    attachExtension(ws);
  });

  httpServer.on("error", (error) => {
    const msg = error?.message || String(error);
    const code = error?.code;
    log("Hub server error:", msg);
    if (activeHttpServer === httpServer) {
      activeHttpServer = null;
    }
    if (activeWss === wss) {
      activeWss = null;
    }
    try {
      wss.close();
    } catch (_) {
      /* ignore */
    }
    try {
      httpServer.close();
    } catch (_) {
      /* ignore */
    }

    if (code === "EADDRINUSE" || /EADDRINUSE/i.test(msg)) {
      waitForHub()
        .then((hub) => {
          if (hub) {
            log(`Port ${WS_PORT} held by hub pid ${hub.pid}; joining as client`);
            return connectAsHubClient();
          }
          if (retryLeft > 0) {
            log(
              `Port ${WS_PORT} in use by a non-hub process; reclaiming (${retryLeft} left).`,
            );
            return new Promise((done, fail) => {
              freeListenPort(WS_PORT, () => {
                setTimeout(() => {
                  startHubServer(retryLeft - 1).then(done, fail);
                }, 100);
              });
            });
          }
          throw new Error(
            `ws://${WS_HOST}:${WS_PORT} still in use. Set CHROME_MCP_WS_PORT or free the port manually.`,
          );
        })
        .then(() => resolve(), reject);
      return;
    }

    reject(error);
  });

  httpServer.listen(WS_PORT, WS_HOST, () => {
    bridgeMode = "hub";
    log(`Hub listening on ws://${WS_HOST}:${WS_PORT}`);
    resolve();
  });
  });
}

function connectAsHubClient() {
  if (shuttingDown) return Promise.resolve();
  closeHubSocket();

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${WS_HOST}:${WS_PORT}${CLIENT_PATH}`);
    hubSocket = ws;
    let settled = false;

    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(handshakeTimer);
      if (hubSocket === ws) hubSocket = null;
      ws.terminate();
      reject(error);
    };
    const handshakeTimer = setTimeout(
      () => fail(new Error("Hub handshake timed out")),
      3000,
    );

    ws.on("open", () => {
      try {
        ws.send(JSON.stringify({ type: "_hello", role: "mcp-client" }));
      } catch (error) {
        fail(error);
      }
    });

    ws.on("message", (raw) => {
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch (error) {
        log("Invalid JSON from hub:", error?.message || String(error));
        return;
      }

      if (message.type === "_heartbeat") return;
      if (message.type === "_hello_ack") {
        if (settled || hubSocket !== ws) return;
        settled = true;
        clearTimeout(handshakeTimer);
        bridgeMode = "client";
        log(`Joined hub on ws://${WS_HOST}:${WS_PORT}${CLIENT_PATH}`);
        resolve();
        return;
      }

      resolvePendingResponse(message);
    });

    ws.on("close", () => {
      if (hubSocket === ws) {
        hubSocket = null;
        if (bridgeMode === "client") {
          bridgeMode = null;
          log("Hub connection closed");
          rejectAllPending("Chrome plugin hub disconnected");
          scheduleBridgeRestart();
        }
      }
      fail(new Error("Hub connection closed before handshake"));
    });

    ws.on("error", (error) => {
      log("Hub client error:", error?.message || String(error));
      fail(error);
    });
  });
}

async function startBridge() {
  if (shuttingDown || bridgeStarting) return;
  if (bridgeMode === "hub" && activeHttpServer) return;
  if (bridgeMode === "client" && hubClientConnected()) return;

  bridgeStarting = true;
  try {
    const existing = await probeHub();
    if (existing) {
      log(`Found existing hub pid ${existing.pid}; joining as client`);
      await connectAsHubClient();
      return;
    }
    await startHubServer();
  } finally {
    bridgeStarting = false;
  }
}

/** 转发到插件并等待异步响应 */
export function sendToExtension(type, payload = {}, options = {}) {
  const timeoutMs = Number(options.timeoutMs) || REQUEST_TIMEOUT_MS;
  const socket = bridgeMode === "client" ? hubSocket : extensionSocket;
  const missingMessage =
    bridgeMode === "client"
      ? "Chrome plugin hub is not connected. Retry after the shared MCP hub is running."
      : "Chrome extension is not connected. Load the extension in Chrome and ensure it can reach ws://127.0.0.1:9527";

  return new Promise((resolve, reject) => {
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      reject(new Error(missingMessage));
      return;
    }

    const requestId = crypto.randomUUID();
    const timer = setTimeout(() => {
      pendingRequests.delete(requestId);
      reject(new Error(`Request timed out after ${timeoutMs}ms: ${type}`));
    }, timeoutMs);

    pendingRequests.set(requestId, { resolve, reject, timer });

    socket.send(
      JSON.stringify({
        requestId,
        type,
        payload,
        ...(bridgeMode === "client" ? { timeoutMs } : {}),
      }),
    );
  });
}

function toolText(data) {
  return {
    content: [
      {
        type: "text",
        text: typeof data === "string" ? data : JSON.stringify(data, null, 2),
      },
    ],
  };
}

/** 截图同时回文字摘要和图片，调用方才能直接看页面。截断的 base64 不当图片。 */
function toolScreenshot(data) {
  const png = typeof data?.pngBase64 === "string" ? data.pngBase64 : "";
  const meta = data && typeof data === "object" ? { ...data } : { value: data };
  delete meta.pngBase64;
  const content = [
    {
      type: "text",
      text: JSON.stringify(meta, null, 2),
    },
  ];
  if (png && data?.truncated !== true) {
    content.push({
      type: "image",
      data: png,
      mimeType: data?.mimeType || "image/png",
    });
  }
  return { content };
}

/** 注册 ping / open_url / get_active_tab，均经 sendToExtension 下发 */
function createMcpServer() {
  const mcpServer = new McpServer({
    name: MCP_NAME,
    version: readMcpVersion(),
  });

  const optionalTabId = z
    .number()
    .int()
    .optional()
    .describe(
      "Chrome tab id. Omit to use the current active tab. Copy from the extension Panel 「复制 tabId」.",
    );

  mcpServer.registerTool(
    "ping",
    {
      description: "Ping the Chrome extension. Returns pong when connected.",
      inputSchema: {},
    },
    async () => {
      const data = await sendToExtension("ping", {});
      return toolText(data ?? "pong");
    },
  );

  mcpServer.registerTool(
    "get_version",
    {
      description:
        "Return this MCP npm package name and version by reading package.json live. Does not require the Chrome extension.",
      inputSchema: {},
    },
    async () =>
      toolText({
        name: MCP_NAME,
        version: readMcpVersion(),
      }),
  );

  mcpServer.registerTool(
    "get_extension_version",
    {
      description:
        "Return the connected Chrome extension version from chrome.runtime.getManifest(). Requires the extension WebSocket.",
      inputSchema: {},
    },
    async () => toolText(await sendToExtension("get_extension_version", {})),
  );

  mcpServer.registerTool(
    "list_skills",
    {
      description:
        "List agent skills maintained by the connected Chrome extension. Call this before any specialized chrome-browser-plugin workflow (Figma compare, design review, etc.). Returns id / name / description only.",
      inputSchema: {},
    },
    async () => toolText(await sendToExtension("list_skills", {})),
  );

  mcpServer.registerTool(
    "get_skill",
    {
      description:
        "Fetch the latest skill markdown from the connected Chrome extension. Pass id or name from list_skills. Follow the returned content instead of any cached/local skill copy.",
      inputSchema: {
        id: z.string().optional().describe("Skill id from list_skills, e.g. figma-page-compare"),
        name: z.string().optional().describe("Same as id; either id or name is required"),
      },
    },
    async (args) => toolText(await sendToExtension("get_skill", args)),
  );

  mcpServer.registerTool(
    "open_url",
    {
      description:
        "Open a URL in a new Chrome tab. Defaults to a background tab (active=false): does not steal the user's current page, but the tab still appears in the tab strip. Subsequent page tools MUST pass the returned tabId, otherwise they hit the user's active tab. Close with tabs action=close when done. Pass active=true only to focus the new tab.",
      inputSchema: {
        url: z.string().url().describe("URL to open, e.g. https://google.com"),
        active: z
          .boolean()
          .optional()
          .describe("If true, focus the new tab. Default false (background)."),
        timeoutMs: z
          .number()
          .int()
          .optional()
          .describe("Wait for load complete; default 30000. Ignored when waitUntil=commit."),
        waitUntil: z
          .enum(["complete", "commit"])
          .optional()
          .describe("complete (default) waits until loaded; commit returns right after create."),
      },
    },
    async ({ url, active, timeoutMs, waitUntil }) => {
      const data = await sendToExtension(
        "open_url",
        { url, active, timeoutMs, waitUntil },
        { timeoutMs: (timeoutMs || 30000) + 5000 },
      );
      return toolText(data);
    },
  );

  mcpServer.registerTool(
    "get_active_tab",
    {
      description: "Get information about the currently active browser tab.",
      inputSchema: {},
    },
    async () => {
      const data = await sendToExtension("get_active_tab", {});
      return toolText(data);
    },
  );

  mcpServer.registerTool(
    "get_target_tab",
    {
      description:
        "Legacy: read an optionally pinned tab. Page tools no longer require pinning; they use tabId or the current active tab. Prefer get_active_tab or tabs list.",
      inputSchema: {},
    },
    async () => {
      const data = await sendToExtension("get_target_tab", {});
      return toolText(data);
    },
  );

  mcpServer.registerTool(
    "set_target_tab",
    {
      description:
        "Legacy optional pin. Page tools do not require this. Prefer passing tabId to each tool, or copy tabId from the extension Panel.",
      inputSchema: {
        tabId: z.number().int().optional().describe("Tab id to pin; omit to pin current active tab"),
        clear: z.boolean().optional().describe("If true, clear pinned target"),
      },
    },
    async ({ tabId, clear }) => {
      const data = await sendToExtension("set_target_tab", { tabId, clear });
      return toolText(data);
    },
  );

  mcpServer.registerTool(
    "run_automation",
    {
      description:
        "Run Automation code in a tab MAIN world (tabId or current active tab). Supports assertVisible/assertText (throws on failure).",
      inputSchema: {
        tabId: optionalTabId,
        code: z.string().describe("Automation JS, e.g. await Automation.click('.btn')"),
        timeoutMs: z.number().int().optional().describe("MCP wait timeout, default 120000"),
      },
    },
    async ({ tabId, code, timeoutMs }) => {
      const data = await sendToExtension(
        "run_automation",
        { tabId, code },
        { timeoutMs: timeoutMs || 120000 },
      );
      return toolText(data);
    },
  );

  mcpServer.registerTool(
    "screenshot_tab",
    {
      description:
        "Capture full-page PNG of a tab (tabId or current active tab). Returns the image plus a short summary. Truncated shots are text only.",
      inputSchema: {
        tabId: optionalTabId,
        maxBase64Length: z.number().int().optional().describe("Default 2000000"),
        timeoutMs: z.number().int().optional().describe("Default 60000"),
      },
    },
    async ({ tabId, maxBase64Length, timeoutMs }) => {
      const data = await sendToExtension(
        "screenshot_tab",
        { tabId, maxBase64Length },
        { timeoutMs: timeoutMs || 60000 },
      );
      return toolScreenshot(data);
    },
  );

  mcpServer.registerTool(
    "set_design_width",
    {
      description:
        "Enable design-size viewport (default 390×812) on a tab (tabId or current active tab) without screenshot.",
      inputSchema: {
        tabId: optionalTabId,
        width: z.number().int().optional().describe("Design width, default 390"),
        height: z.number().int().optional().describe("Design height, default 812"),
        timeoutMs: z.number().int().optional().describe("Default 30000"),
      },
    },
    async ({ tabId, width, height, timeoutMs }) => {
      const data = await sendToExtension(
        "set_design_width",
        { tabId, width, height },
        { timeoutMs: timeoutMs || 30000 },
      );
      return toolText(data);
    },
  );

  mcpServer.registerTool(
    "screenshot_design_width",
    {
      description:
        "Capture full-page PNG of a tab at the Figma frame width. Pass the actual root frame width from Figma metadata (commonly 375/390, any width OK). Do not omit width and do not use the Panel 设计稿尺寸 checkbox (that checkbox is fixed at 390×812). If offsetWidth does not match width, enables mobile emulation at that width first.",
      inputSchema: {
        tabId: optionalTabId,
        width: z
          .number()
          .int()
          .optional()
          .describe("Figma root frame width, rounded. Commonly 375/390; any width OK. Required for compare."),
        height: z
          .number()
          .int()
          .optional()
          .describe("Viewport height, default 812. Do not pass the full artboard height."),
        maxBase64Length: z.number().int().optional().describe("Default 2000000"),
        timeoutMs: z.number().int().optional().describe("Default 90000"),
      },
    },
    async ({ tabId, width, height, maxBase64Length, timeoutMs }) => {
      const data = await sendToExtension(
        "screenshot_design_width",
        { tabId, width, height, maxBase64Length },
        { timeoutMs: timeoutMs || 90000 },
      );
      return toolScreenshot(data);
    },
  );

  mcpServer.registerTool(
    "get_dom_snapshot",
    {
      description:
        "DOM snapshot of a tab (tabId or current active tab) for Figma compare: rect/spacing (gapBelow/gapRight), size, padding/margin, borderRadius, border, color/backgroundColor, fontSize/lineHeight/fontWeight, opacity, disabled. Prefer after screenshot_design_width.",
      inputSchema: {
        tabId: optionalTabId,
        maxNodes: z.number().int().optional().describe("Default 120"),
        timeoutMs: z.number().int().optional().describe("Default 60000"),
      },
    },
    async ({ tabId, maxNodes, timeoutMs }) => {
      const data = await sendToExtension(
        "get_dom_snapshot",
        { tabId, maxNodes },
        { timeoutMs: timeoutMs || 60000 },
      );
      return toolText(data);
    },
  );

  mcpServer.registerTool(
    "show_design_diffs",
    {
      description:
        "Push Figma-vs-page compare result to the Chrome extension Panel sl-dialog. Page shot is cached by screenshot_design_width — do NOT pass pageImageBase64. Prefer putting the Figma get_screenshot https URL into figmaImageBase64 (URL accepted). Optional figmaImageUrl can mirror the same URL. After call, verify hasFigmaImage===true or retry. Optional tabId; omit to use the current active tab. Tell user to view Panel dialog — do NOT dump markdown tables in chat.",
      inputSchema: {
        tabId: optionalTabId,
        pageUrl: z.string().optional(),
        figmaNodeId: z.string().optional(),
        figmaFileKey: z.string().optional(),
        figmaImageBase64: z
          .string()
          .optional()
          .describe(
            "PREFERRED: Figma get_screenshot https URL (extension accepts URL here). Also accepts raw base64 / data URL. Avoid huge base64 when URL works.",
          ),
        figmaImageUrl: z
          .string()
          .optional()
          .describe("Optional mirror of the same Figma image URL; prefer also setting figmaImageBase64 to the URL"),
        pageImageBase64: z
          .string()
          .optional()
          .describe("DEPRECATED — ignored; extension uses cached page shot from screenshot_design_width"),
        statusBarHeight: z
          .number()
          .optional()
          .describe(
            "Actual design-px height of the Figma mobile status bar. The page shot is shifted down by this. Omit or 0 if none. Do not hardcode 44.",
          ),
        titleBarHeight: z
          .number()
          .optional()
          .describe(
            "Actual design-px height of the Figma title/nav bar, only when that bar is absent on the H5 page. Added to the downward page-shot shift. 0 if the H5 already shows it.",
          ),
        diffs: z
          .array(z.record(z.any()))
          .describe(
            "Mismatched nodes: [{ selector, figmaNodeId?, figmaName?, note?, issues: [{ prop, actual, expected, unit? }] }]. Dedupe same-pattern issues; ignore gapBelow<0 and ≤1px noise.",
          ),
      },
    },
    async (args) => {
      const resolved = await resolveLocalFileFields(args, ["figmaImageBase64"]);
      // 页面图由扩展缓存，去掉 AI 回传避免截断图覆盖缓存
      delete resolved.pageImageBase64;
      delete resolved.pageImage;
      const data = await sendToExtension("show_design_diffs", resolved, {
        timeoutMs: 60000,
      });
      return toolText(data);
    },
  );

  mcpServer.registerTool(
    "get_network_requests",
    {
      description:
        "Get cached network captures for a tab (tabId or current active tab): page fetch/XHR plus chrome.webRequest.",
      inputSchema: {
        tabId: optionalTabId,
        urlPattern: z.string().optional().describe("Filter by URL substring"),
        method: z.string().optional().describe("HTTP method, e.g. GET"),
        kind: z
          .string()
          .optional()
          .describe("fetch, xhr, or webRequest type such as script/image/document"),
        sinceMs: z.number().int().optional().describe("Only entries captured at/after this epoch ms"),
        includeBody: z.boolean().optional().describe("Include request/response body; default true"),
        limit: z.number().int().optional().describe("Default 50"),
      },
    },
    async (args) => toolText(await sendToExtension("get_network_requests", args)),
  );

  mcpServer.registerTool(
    "get_page_context",
    {
      description:
        "Get page environment (normal/DevTools/Chii), current logged-in user, language, JSBridge/dark/mock/design-size state, and current flow summary. Optional tabId; omit to use the current active tab. Requires the extension Panel for Chii/flow data.",
      inputSchema: { tabId: optionalTabId },
    },
    async (args) => toolText(await sendToExtension("get_page_context", args)),
  );

  mcpServer.registerTool(
    "set_page_settings",
    {
      description:
        "Set page controls exposed by the extension Panel (tabId or current active tab): language, simulated in-app JSBridge, dark skin, design-size viewport, and Mock master switch. Chii is supported except design-size.",
      inputSchema: {
        tabId: optionalTabId,
        language: z.enum(["zhCn", "zhTc", "en"]).optional(),
        jsBridge: z.boolean().optional(),
        darkSkin: z.boolean().optional(),
        designSize: z.boolean().optional(),
        mockEnabled: z.boolean().optional(),
        width: z.number().int().optional().describe("Design viewport width, default 390"),
        height: z.number().int().optional().describe("Design viewport height, default 812"),
        reload: z.boolean().optional().describe("Reload after storage-backed changes; default true"),
      },
    },
    async (args) =>
      toolText(
        await sendToExtension("set_page_settings", args, { timeoutMs: 60000 }),
      ),
  );

  mcpServer.registerTool(
    "quick_sms_login",
    {
      description:
        "Log a tab in by phone using the Panel (tabId or current active tab)'s quick SMS login capability, then apply the returned session storage plan. Non-production environments only; supports Chii when its Panel connection is active.",
      inputSchema: {
        tabId: optionalTabId,
        phone: z.string().min(1),
        areaCode: z.string().optional().describe('Default "+86"'),
        env: z.enum(["sit", "uat", "dev", "gray"]).optional().describe("Default sit"),
        code: z.string().optional().describe("Test SMS code, default 123456"),
      },
    },
    async (args) =>
      toolText(
        await sendToExtension("quick_sms_login", args, { timeoutMs: 120000 }),
      ),
  );

  mcpServer.registerTool(
    "list_panel_requests",
    {
      description:
        "List the requests currently shown/captured by the extension Panel, including DevTools and Chii data. Each item includes tags for jsBridge / mock / chii / whistle. Returns stable rowId values for detail/document lookup.",
      inputSchema: {
        urlPattern: z.string().optional(),
        type: z
          .string()
          .optional()
          .describe("Panel resource type, e.g. xhr, document, script, image, websocket"),
        jsBridge: z
          .boolean()
          .optional()
          .describe("If true, only JSBridge calls; if false, exclude them"),
        mock: z
          .boolean()
          .optional()
          .describe("If true, only Mock-hit requests; if false, exclude them"),
        limit: z.number().int().min(1).max(200).optional().describe("Default 50"),
      },
    },
    async (args) =>
      toolText(await sendToExtension("list_panel_requests", args)),
  );

  const requestSelectorSchema = {
    rowId: z.union([z.string(), z.number()]).optional(),
    url: z.string().optional().describe("Substring match; newest match wins"),
    index: z.number().int().min(0).optional(),
  };

  mcpServer.registerTool(
    "get_panel_request",
    {
      description:
        "Get one Panel request's headers, request/response data and optionally decrypted response body. Select by rowId (preferred), URL substring, or zero-based index.",
      inputSchema: {
        ...requestSelectorSchema,
        includeResponseBody: z.boolean().optional().describe("Default true"),
        decrypt: z.boolean().optional().describe("Default true"),
      },
    },
    async (args) =>
      toolText(
        await sendToExtension("get_panel_request", args, { timeoutMs: 60000 }),
      ),
  );

  mcpServer.registerTool(
    "get_api_document",
    {
      description:
        "Get the bundled API document matched to a captured Panel request. generatedAt and documentation timestamps are reference-only — trust the live response, not the doc time.",
      inputSchema: requestSelectorSchema,
    },
    async (args) => toolText(await sendToExtension("get_api_document", args)),
  );

  mcpServer.registerTool(
    "get_flow_nodes",
    {
      description:
        "Get the current Panel flow-chart route, active node, and all flow nodes. Works with the Panel's normal, DevTools, and Chii route context.",
      inputSchema: {},
    },
    async () => toolText(await sendToExtension("get_flow_nodes", {})),
  );

  mcpServer.registerTool(
    "manage_mock_config",
    {
      description:
        "List/get/create/update/delete Mock interfaces, enable/disable an interface, or upsert/delete a scenario. Mutations require a write-authorized Mock data folder in the extension; changes are written to disk and synced to the runtime mirror.",
      inputSchema: {
        action: z
          .enum([
            "list",
            "get",
            "create",
            "update",
            "delete",
            "set_enabled",
            "upsert_scenario",
            "delete_scenario",
          ])
          .describe("Mock operation"),
        name: z.string().optional().describe("Interface name"),
        newName: z.string().optional().describe("Rename target for update"),
        groupId: z.string().optional(),
        enabled: z.boolean().optional(),
        config: z.record(z.any()).optional(),
        fileName: z.string().optional(),
        content: z.string().optional(),
        activate: z.boolean().optional().describe("Apply upserted scenario; default true"),
      },
    },
    async (args) =>
      toolText(
        await sendToExtension("manage_mock_config", args, {
          timeoutMs: 120000,
        }),
      ),
  );

  mcpServer.registerTool(
    "snapshot",
    {
      description:
        "Accessibility snapshot of a tab (tabId or current active tab) with stable refs (e1, e2…). Use refs with click/fill/type/scroll. Chii Panel is also supported.",
      inputSchema: {
        tabId: optionalTabId,
        maxNodes: z.number().int().optional().describe("Default 120, max 400"),
      },
    },
    async (args) =>
      toolText(await sendToExtension("snapshot", args, { timeoutMs: 30000 })),
  );

  mcpServer.registerTool(
    "click",
    {
      description:
        "Click on a tab (tabId or current active tab). Prefer snapshot ref; also accepts selector, visible text, or x/y (CDP mouse events).",
      inputSchema: {
        tabId: optionalTabId,
        ref: z.string().optional().describe("Ref from snapshot, e.g. e3"),
        selector: z.string().optional(),
        text: z.string().optional().describe("Visible accessible name or inner text"),
        x: z.number().optional(),
        y: z.number().optional(),
        button: z.enum(["left", "right", "middle"]).optional(),
        clickCount: z.number().int().optional(),
      },
    },
    async (args) =>
      toolText(await sendToExtension("click", args, { timeoutMs: 30000 })),
  );

  mcpServer.registerTool(
    "fill",
    {
      description:
        "Set an input/textarea value by snapshot ref, selector, or visible text.",
      inputSchema: {
        tabId: optionalTabId,
        ref: z.string().optional(),
        selector: z.string().optional(),
        text: z.string().optional(),
        value: z.string(),
      },
    },
    async (args) =>
      toolText(await sendToExtension("fill", args, { timeoutMs: 30000 })),
  );

  mcpServer.registerTool(
    "type",
    {
      description: "Type into a snapshot ref character by character. clear defaults to true.",
      inputSchema: {
        tabId: optionalTabId,
        ref: z.string(),
        text: z.string(),
        delay: z.number().int().optional().describe("Per-key delay ms, default 20"),
        clear: z.boolean().optional().describe("Clear existing value first; default true"),
      },
    },
    async (args) =>
      toolText(await sendToExtension("type", args, { timeoutMs: 60000 })),
  );

  mcpServer.registerTool(
    "press_key",
    {
      description: "Dispatch a key (Enter, Tab, Escape, Backspace, ArrowDown…) on a ref or the focused element.",
      inputSchema: {
        tabId: optionalTabId,
        key: z.string(),
        ref: z.string().optional(),
        ctrlKey: z.boolean().optional(),
        metaKey: z.boolean().optional(),
        altKey: z.boolean().optional(),
        shiftKey: z.boolean().optional(),
      },
    },
    async (args) =>
      toolText(await sendToExtension("press_key", args, { timeoutMs: 15000 })),
  );

  mcpServer.registerTool(
    "scroll",
    {
      description:
        "Scroll the page or a target. With ref/selector/text and no x/y, scrolls that element into view. With x/y, sends a real wheel event at the target center, or at the viewport center when no target is given (default y=400). Use this for custom scrollers that ignore scrollTop.",
      inputSchema: {
        tabId: optionalTabId,
        ref: z.string().optional(),
        selector: z.string().optional(),
        text: z.string().optional(),
        x: z.number().optional().describe("Horizontal wheel delta. Positive scrolls right."),
        y: z.number().optional().describe("Vertical wheel delta. Positive scrolls down. Default 400 when a wheel is sent."),
        block: z.enum(["start", "center", "end", "nearest"]).optional(),
      },
    },
    async (args) =>
      toolText(await sendToExtension("scroll", args, { timeoutMs: 15000 })),
  );

  mcpServer.registerTool(
    "tabs",
    {
      description:
        "List/create/close/select Chrome tabs. Optional pin=true keeps the legacy pin; default is off.",
      inputSchema: {
        action: z.enum(["list", "new", "close", "select"]).describe("Tab operation"),
        url: z.string().optional().describe("For new"),
        tabId: z.number().int().optional().describe("For close/select"),
        active: z.boolean().optional().describe("Whether new tab is focused; default true"),
        pin: z.boolean().optional().describe("Legacy optional pin; default false"),
        currentWindow: z.boolean().optional().describe("list current window only; default true"),
      },
    },
    async (args) => toolText(await sendToExtension("tabs", args)),
  );

  mcpServer.registerTool(
    "wait",
    {
      description:
        "Wait for a selector, snapshot ref, URL substring, or network idle on a tab (tabId or current active tab).",
      inputSchema: {
        tabId: optionalTabId,
        kind: z
          .enum(["selector", "ref", "url", "network_idle"])
          .optional()
          .describe("Inferred from selector/url when omitted; otherwise network_idle"),
        selector: z.string().optional(),
        ref: z.string().optional(),
        url: z.string().optional().describe("URL substring"),
        quietMs: z.number().int().optional().describe("network_idle quiet window, default 500"),
        timeoutMs: z.number().int().optional().describe("Default 15000"),
      },
    },
    async (args) =>
      toolText(
        await sendToExtension("wait", args, {
          timeoutMs: (args.timeoutMs || 15000) + 5000,
        }),
      ),
  );

  mcpServer.registerTool(
    "get_console_logs",
    {
      description:
        "Read recent console logs from a tab (tabId or current active tab) or Chii Runtime.consoleAPICalled buffer.",
      inputSchema: {
        tabId: optionalTabId,
        level: z.enum(["log", "info", "warn", "error", "debug"]).optional(),
        limit: z.number().int().optional().describe("Default 80"),
        clear: z.boolean().optional().describe("Clear buffer after read"),
      },
    },
    async (args) => toolText(await sendToExtension("get_console_logs", args)),
  );

  mcpServer.registerTool(
    "goto",
    {
      description:
        "Navigate the current tab (or tabId) to a URL without opening a new tab.",
      inputSchema: {
        tabId: optionalTabId,
        url: z.string().describe("Absolute URL"),
        waitUntil: z.enum(["load", "commit"]).optional().describe("Default load"),
        timeoutMs: z.number().int().optional().describe("Default 30000"),
      },
    },
    async (args) =>
      toolText(await sendToExtension("goto", args, { timeoutMs: 60000 })),
  );

  mcpServer.registerTool(
    "go_back",
    {
      description: "History back on a tab (tabId or current active tab).",
      inputSchema: {
        tabId: optionalTabId,
        waitUntil: z.enum(["load", "commit"]).optional(),
        timeoutMs: z.number().int().optional(),
      },
    },
    async (args) => toolText(await sendToExtension("go_back", args)),
  );

  mcpServer.registerTool(
    "go_forward",
    {
      description: "History forward on a tab (tabId or current active tab).",
      inputSchema: {
        tabId: optionalTabId,
        waitUntil: z.enum(["load", "commit"]).optional(),
        timeoutMs: z.number().int().optional(),
      },
    },
    async (args) => toolText(await sendToExtension("go_forward", args)),
  );

  mcpServer.registerTool(
    "eval_js",
    {
      description:
        "Evaluate JavaScript in the page MAIN world and return a JSON-serializable value. Prefer an expression, or use return in a statement body.",
      inputSchema: {
        tabId: optionalTabId,
        code: z.string().describe("JS expression or async function body"),
      },
    },
    async (args) =>
      toolText(await sendToExtension("eval_js", args, { timeoutMs: 30000 })),
  );

  mcpServer.registerTool(
    "hover",
    {
      description:
        "Hover via CDP mouseMoved. Target with ref, selector, text, or x/y.",
      inputSchema: {
        tabId: optionalTabId,
        ref: z.string().optional(),
        selector: z.string().optional(),
        text: z.string().optional(),
        x: z.number().optional(),
        y: z.number().optional(),
      },
    },
    async (args) =>
      toolText(await sendToExtension("hover", args, { timeoutMs: 20000 })),
  );

  mcpServer.registerTool(
    "fill_form",
    {
      description:
        "Fill multiple fields in one call. Each field needs value plus ref, selector, or text.",
      inputSchema: {
        tabId: optionalTabId,
        fields: z
          .array(
            z.object({
              ref: z.string().optional(),
              selector: z.string().optional(),
              text: z.string().optional(),
              value: z.union([z.string(), z.boolean(), z.number()]),
            }),
          )
          .describe("[{ selector, value }]"),
      },
    },
    async (args) =>
      toolText(await sendToExtension("fill_form", args, { timeoutMs: 60000 })),
  );

  mcpServer.registerTool(
    "drag",
    {
      description:
        "Drag with CDP mouse events. Provide from/to as x+y or fromRef/toRef / selector / text.",
      inputSchema: {
        tabId: optionalTabId,
        fromX: z.number().optional(),
        fromY: z.number().optional(),
        toX: z.number().optional(),
        toY: z.number().optional(),
        fromRef: z.string().optional(),
        toRef: z.string().optional(),
        fromSelector: z.string().optional(),
        toSelector: z.string().optional(),
        fromText: z.string().optional(),
        toText: z.string().optional(),
        steps: z.number().int().optional().describe("Default 8"),
      },
    },
    async (args) =>
      toolText(await sendToExtension("drag", args, { timeoutMs: 30000 })),
  );

  mcpServer.registerTool(
    "upload_file",
    {
      description:
        "Set files on an input[type=file] via CDP DOM.setFileInputFiles. files must be absolute local paths Chrome can read.",
      inputSchema: {
        tabId: optionalTabId,
        selector: z.string().optional().describe("CSS selector for the file input"),
        ref: z.string().optional(),
        path: z.string().optional().describe("Single absolute path"),
        files: z.array(z.string()).optional().describe("Absolute paths"),
      },
    },
    async (args) =>
      toolText(await sendToExtension("upload_file", args, { timeoutMs: 30000 })),
  );

  mcpServer.registerTool(
    "debugger_attach",
    {
      description:
        "Attach chrome.debugger to a tab. First CDP call also auto-attaches.",
      inputSchema: { tabId: optionalTabId },
    },
    async (args) => toolText(await sendToExtension("debugger_attach", args)),
  );

  mcpServer.registerTool(
    "debugger_detach",
    {
      description:
        "Detach chrome.debugger from a tab. May also end design-size emulation on that tab.",
      inputSchema: { tabId: optionalTabId },
    },
    async (args) => toolText(await sendToExtension("debugger_detach", args)),
  );

  mcpServer.registerTool(
    "cdp_send",
    {
      description:
        "Send a raw Chrome DevTools Protocol command. Auto-attaches debugger. Example method: Runtime.evaluate",
      inputSchema: {
        tabId: optionalTabId,
        method: z.string().describe("CDP method, e.g. Runtime.evaluate"),
        params: z.record(z.any()).optional(),
      },
    },
    async (args) =>
      toolText(await sendToExtension("cdp_send", args, { timeoutMs: 30000 })),
  );

  mcpServer.registerTool(
    "cdp_events",
    {
      description:
        "Read buffered CDP events for a tab after debugger_attach or cdp_send. Enable the domain first (e.g. Network.enable).",
      inputSchema: {
        tabId: optionalTabId,
        method: z.string().optional().describe("Filter, e.g. Network.responseReceived"),
        sinceSeq: z.number().int().optional(),
        limit: z.number().int().optional().describe("Default 100"),
        clear: z.boolean().optional(),
      },
    },
    async (args) => toolText(await sendToExtension("cdp_events", args)),
  );

  mcpServer.registerTool(
    "handle_dialog",
    {
      description:
        "Accept/dismiss a JS alert/confirm/prompt on the tab. Call debugger_attach first or let this auto-attach. Omit accept to peek pending dialog.",
      inputSchema: {
        tabId: optionalTabId,
        accept: z.boolean().optional().describe("Default true if handling"),
        action: z.enum(["accept", "dismiss"]).optional(),
        promptText: z.string().optional(),
        peek: z.boolean().optional(),
      },
    },
    async (args) => toolText(await sendToExtension("handle_dialog", args)),
  );

  return mcpServer;
}

async function main() {
  try {
    await startBridge();
  } catch (error) {
    log("Bridge start failed:", error?.message || String(error));
    scheduleBridgeRestart();
  }

  const mcpServer = createMcpServer();
  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);

  log(`MCP stdio server started (${MCP_NAME} ${readMcpVersion()})`);

  // Cursor 关/重启 MCP：stdio 断开或发信号时立刻释放 9527
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.stdin.on("end", () => shutdown("stdin end"));
  process.stdin.on("close", () => shutdown("stdin close"));
}

main().catch((error) => {
  log("Fatal error:", error?.message || String(error));
  process.exit(1);
});

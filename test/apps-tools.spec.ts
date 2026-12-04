import { createHash, generateKeyPairSync, randomInt, randomUUID, verify } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AxiosInstance } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BGOSAdapter } from "../src/adapter.js";
import { BGOS_AGENT_HINTS } from "../src/agent-hints.js";
import { appendAgentHints } from "../src/capabilities.js";
import { createInboundHandler, type DispatchArgs } from "../src/inbound-handler.js";
import type { InboundMessagePayload } from "../src/types.js";
import { MockBgosServer } from "./mocks/mock-bgos-server.js";

const assistantId = randomInt(1, 100_000);
const chatId = randomInt(1, 100_000);
const owner = "owner";
const root = `/api/v1/app-connections/agents/${assistantId}`;
const signingEnv = `BGOS_ASSISTANT_SIGNING_KEY_${assistantId}`;
const run = { connectionId: "work_account", tool: "TASK_UPDATE", arguments: { title: "Review" } };
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const marker = (op: string, args: object) =>
  "[[BGOS_BOARDS]]" + JSON.stringify({ op, ...args }) + "[[/BGOS_BOARDS]]";

describe("connected app tools through the reply handle", () => {
  let server: MockBgosServer;
  let adapter: BGOSAdapter;
  let turns: DispatchArgs[];
  let stateDir: string;
  let messageId: number;
  let pairing: string;

  beforeEach(async () => {
    server = new MockBgosServer();
    stateDir = mkdtempSync(join(tmpdir(), "app-tools-"));
    vi.stubEnv("GOBOT_HOME", stateDir);
    vi.stubEnv(signingEnv, privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"));
    pairing = randomUUID();
    adapter = new BGOSAdapter({ baseUrl: await server.start(), pairingToken: pairing });
    // The identity refresh normally fills these two values from whoami.
    Object.assign(adapter, { userId: owner });
    vi.spyOn(adapter, "getRouteForAssistant").mockReturnValue("general");
    turns = [];
    adapter.setDispatch(async turn => { turns.push(turn); });
    messageId = randomInt(1, 100_000);
  });
  afterEach(async () => {
    await server.stop();
    vi.unstubAllEnvs();
    rmSync(stateDir, { recursive: true, force: true });
  });

  async function inbound(wire: Record<string, unknown> = { sender: { relationship: "owner", userId: owner } }) {
    const ws = (adapter as unknown as {
      ws: { normalizeInbound(raw: unknown): InboundMessagePayload };
    }).ws;
    const event = ws.normalizeInbound({
      assistantId, chatId, messageId: ++messageId, userId: owner, text: "Use the app.", ...wire,
    });
    await createInboundHandler({
      boards: adapter.boards, outbound: adapter.outbound,
      getRouteForAssistant: () => "general",
      getDispatch: () => async turn => { turns.push(turn); },
    })(event);
    return turns.at(-1)!.replyHandle;
  }

  async function call(op: string, args: object = {}, wire?: Record<string, unknown>) {
    const handle = await inbound(wire);
    await handle.sendText(marker(op, args));
    await adapter.boards.flush();
    return turns.at(-1)!.text;
  }

  function checkWire(method: string, path: string, body?: object) {
    expect(server.requests.length).toBe(1);
    const req = server.requests[0]!;
    const url = new URL(req.url, "http://localhost");
    expect([req.method, url.pathname, req.body]).toEqual([method, root + path, body]);
    const headers = req.headers;
    expect(headers["x-bgos-pairing"] === pairing).toBe(true);
    expect(headers["x-bgos-acting-user"]).toBe(owner);
    expect(headers["x-caller-assistant-id"]).toBe(String(assistantId));
    const fingerprint = createHash("sha256").update(publicKey.export({ format: "der", type: "spki" })).digest("base64url");
    expect(headers["x-bgos-a2a-key-id"]).toBe(`a${assistantId}.${fingerprint}`);
    const digest = createHash("sha256").update(body ? JSON.stringify(body) : "").digest("hex");
    const canonical = ["BGOS-A2A-V1", method, url.pathname, assistantId, assistantId, "", digest, "",
      headers["x-bgos-a2a-timestamp"], headers["x-bgos-a2a-nonce"]].join("\n");
    const signature = headers["x-bgos-a2a-signature"]!;
    expect(signature.startsWith("v1=")).toBe(true);
    expect(verify(null, Buffer.from(canonical), publicKey, Buffer.from(signature.slice(3), "base64url"))).toBe(true);
    return url.searchParams;
  }

  it("teaches all three names and approval semantics with either source of hints", () => {
    for (const hints of [BGOS_AGENT_HINTS, appendAgentHints("", "# BGOS Channel Agent Capabilities")]) {
      for (const name of ["apps_list", "apps_tools", "apps_run"]) expect(hints).toContain(name);
      expect(hints).toMatch(/owner grants apps per agent.*Reads run directly.*owner's tap.*recorded/);
      expect(hints).toMatch(/owner has been asked and nothing has run yet.*Do not submit it again/);
    }
  });

  it("lists grants with a signed GET", async () => {
    const grants = { connections: [{ id: run.connectionId, app: "tasks", status: "connected" }] };
    server.stage("GET", root + "/grants", 200, grants);
    expect(await call("apps_list")).toContain(JSON.stringify(grants));
    expect(checkWire("GET", "/grants").size).toBe(0);
  });

  it("encodes only the catalog filters and returns schemas and the next cursor on a poll turn", async () => {
    const query = { app: "tasks", search: "work & home", cursor: "+/=" };
    const page = { tools: [{ name: run.tool, inputSchema: { type: "object" } }], nextCursor: "more" };
    server.stage("GET", root + "/tools", 200, page);
    expect(await call("apps_tools", query, { sender_user_id: owner, sender_relationship: "owner", chat_kind: "main" })).toContain(JSON.stringify(page));
    expect(Object.fromEntries(checkWire("GET", "/tools"))).toEqual(query);
  });

  it("holds one signed POST during approval and returns the settled result", async () => {
    const completed = { successful: true, data: { updated: true }, error: null };
    let allowOnce!: () => void;
    const decision = new Promise<void>(resolve => { allowOnce = resolve; });
    const http = (adapter.api as unknown as { http: AxiosInstance }).http;
    const pending = vi.fn(async (config) => {
      await decision;
      return { config, status: 200, headers: {}, statusText: "OK", data: JSON.stringify(completed) };
    });
    http.defaults.adapter = pending;
    const handle = await inbound();
    await handle.sendText(marker("apps_run", run));
    await handle.sendText(marker("apps_run", run));
    try {
      expect(pending).toHaveBeenCalledTimes(1);
      expect(pending.mock.calls[0]![0]).toMatchObject({
        timeout: 135_000, maxRedirects: 0, data: JSON.stringify(run),
        signal: expect.any(AbortSignal),
      });
      expect(turns).toHaveLength(1);
    } finally {
      allowOnce();
      await adapter.boards.flush();
    }
    expect(turns.at(-1)!.text).toContain(JSON.stringify(completed));
    expect(pending).toHaveBeenCalledTimes(1);
  });

  it.each([
    [403, { message: "You need a grant for this app and agent." }, "HTTP 403. You need a grant for this app and agent."],
    [403, { message: "The write was denied." }, "HTTP 403. The write was denied."],
    [403, { message: "The approval timed out." }, "HTTP 403. The approval timed out. Nothing ran. Do not retry automatically."],
    [503, {}, "HTTP 503. The connected app request failed. The server did not confirm the outcome. Do not retry automatically."],
    [200, {}, "The server did not confirm the outcome. Do not retry automatically."],
    [200, { successful: false, error: "Input rejected." }, "Input rejected."],
  ] as const)("returns the refusal or unknown outcome as text for %j %j", async (status, body, expected) => {
    server.stage("POST", root + "/execute", status, body);
    expect(await call("apps_run", run)).toContain(expected);
    // A follow-up generated from that result cannot automatically repeat the action.
    await turns.at(-1)!.replyHandle.sendText(marker("apps_run", run));
    await adapter.boards.flush();
    checkWire("POST", "/execute", run);
  });

  it.each([
    ["apps_list", { assistantId }, "apps_list takes no arguments."],
    ["apps_tools", { app: "A/B" }, "Use an app name from apps_list"],
    ["apps_tools", { search: "a".repeat(101) }, "up to 100 search characters"],
    ["apps_tools", { search: "\n" }, "up to 100 search characters"],
    ["apps_tools", { cursor: "a".repeat(8193) }, "a cursor from apps_tools"],
    ["apps_run", { ...run, arguments: [] }, "Provide a connectionId from apps_list"],
    ["apps_run", { ...run, tool: "lowercase" }, "a tool name from apps_tools"],
    ["apps_run", { ...run, connectionId: "/other" }, "a connectionId from apps_list"],
  ] as const)("validates %s inputs before sending", async (op, args, expected) => {
    expect(await call(op, args)).toContain(expected);
    expect(server.requests.length).toBe(0);
  });

  it.each([
    {}, { sender_relationship: "shared_recipient", sender_user_id: "guest" },
    { sender: { relationship: "owner", userId: "guest" } },
    { sender_relationship: "owner", sender_user_id: owner, chat_kind: "room" },
    { sender_relationship: "owner", sender_user_id: owner, senderType: "system" },
    { sender_relationship: "owner", sender_user_id: owner, peerConversationId: randomInt(1, 100_000) },
  ])("requires a private human owner turn for every tool", async wire => {
    for (const op of ["apps_list", "apps_tools", "apps_run"]) {
      expect(await call(op, op === "apps_run" ? run : {}, wire)).toContain("Only the owner can use these app connections.");
    }
    expect(server.requests.length).toBe(0);
  });

  it("keeps the sender across discovery and grants a new owner request a fresh execution", async () => {
    server.stage("GET", root + "/grants", 200, { connections: [] });
    await call("apps_list");
    server.stage("GET", root + "/tools", 200, { tools: [], nextCursor: null });
    await turns.at(-1)!.replyHandle.sendText(marker("apps_tools", {}));
    await adapter.boards.flush();
    expect(turns.at(-1)!.text).toContain('"nextCursor":null');
    for (let attempt = 0; attempt < 2; attempt++) {
      server.stage("POST", root + "/execute", 200, { successful: true, data: {}, error: null });
      await call("apps_run", run);
    }
    expect(server.requests.map(req => req.url)).toEqual([
      root + "/grants", root + "/tools", root + "/execute", root + "/execute",
    ]);
  });

  it("can request a fresh read after a confirmed result without replaying the original marker", async () => {
    const read = { ...run, tool: "TASK_LIST", arguments: {} };
    const before = { successful: true, data: { count: 1 }, error: null };
    const after = { successful: true, data: { count: 2 }, error: null };
    server.stage("POST", root + "/execute", 200, before);
    const first = { ...read, reqId: "before" };
    expect(await call("apps_run", first)).toContain(JSON.stringify(before));
    await turns.at(-1)!.replyHandle.sendText(marker("apps_run", first));
    await adapter.boards.flush();
    server.stage("POST", root + "/execute", 200, after);
    await turns.at(-1)!.replyHandle.sendText(marker("apps_run", { ...read, reqId: "after" }));
    await adapter.boards.flush();
    expect(turns.at(-1)!.text).toContain(JSON.stringify(after));
    expect(server.requests.length).toBe(2);
  });

  it("reports an interrupted execute without exposing the transport error or retrying", async () => {
    const http = (adapter.api as unknown as { http: AxiosInstance }).http;
    const interrupted = vi.fn().mockRejectedValue(new Error("connection closed"));
    http.defaults.adapter = interrupted;
    const text = await call("apps_run", run);
    expect(text).toContain("The server did not confirm the outcome. Do not retry automatically.");
    expect(text).not.toContain("connection closed");
    expect(interrupted).toHaveBeenCalledTimes(1);
  });

  it("bounds refusal text without splitting a character", async () => {
    const prefix = "x".repeat(499);
    server.stage("GET", root + "/grants", 403, { message: prefix + "🌐" });
    expect(await call("apps_list")).toMatch(new RegExp("HTTP 403\\. " + prefix + "$"));
    checkWire("GET", "/grants");
  });

  it("requires this assistant's signing identity before sending", async () => {
    vi.stubEnv(signingEnv, "");
    expect(await call("apps_list")).toContain("This computer needs a signing identity for this agent to use connected apps.");
    expect(server.requests.length).toBe(0);
  });

  it("preserves a confirmed but withheld result", async () => {
    const result = { successful: true, data: { withheld: true, reason: "The action ran. Do not run it again." }, error: null };
    server.stage("POST", root + "/execute", 200, result);
    expect(await call("apps_run", run)).toContain(JSON.stringify(result));
    await turns.at(-1)!.replyHandle.sendText(marker("apps_run", { ...run, reqId: "another" }));
    await adapter.boards.flush();
    checkWire("POST", "/execute", run);
  });
});

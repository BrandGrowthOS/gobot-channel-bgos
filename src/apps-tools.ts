import { createHash, createPrivateKey, createPublicKey, randomUUID, sign } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AxiosInstance } from "axios";
import { z } from "zod";

const list = z.strictObject({});
const catalog = z.strictObject({
  app: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).optional(),
  search: z.string().max(100).regex(/^[^\p{Cc}]*$/u).optional(),
  cursor: z.string().max(8192).optional(),
});
const action = z.strictObject({
  connectionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  tool: z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/),
  arguments: z.record(z.string(), z.unknown()),
});

export const APP_TOOL_NAMES = ["apps_list", "apps_tools", "apps_run"] as const;
export type AppToolName = typeof APP_TOOL_NAMES[number];
export function isAppTool(name: string): name is AppToolName {
  return APP_TOOL_NAMES.some(tool => tool === name);
}

export interface AppPlan {
  kind: "apps";
  method: "GET" | "POST";
  path: "/grants" | "/tools" | "/execute";
  params: Record<string, string> | null;
  json: Record<string, unknown> | null;
}

export class AppInputError extends Error {}

export function planAppRequest(name: AppToolName, args: Record<string, unknown>): AppPlan {
  switch (name) {
    case "apps_list":
      if (!list.safeParse(args).success) throw new AppInputError("apps_list takes no arguments.");
      return { kind: "apps", method: "GET", path: "/grants", params: null, json: null };
    case "apps_tools": {
      const input = catalog.safeParse(args);
      if (!input.success) {
        throw new AppInputError("Use an app name from apps_list, up to 100 search characters, and a cursor from apps_tools.");
      }
      return { kind: "apps", method: "GET", path: "/tools", params: input.data, json: null };
    }
    case "apps_run":
      if (!action.safeParse(args).success) {
        throw new AppInputError("Provide a connectionId from apps_list, a tool name from apps_tools, and an arguments object.");
      }
      return {
        kind: "apps", method: "POST", path: "/execute", params: null,
        json: { connectionId: args.connectionId, tool: args.tool, arguments: args.arguments },
      };
  }
}

type AppAnswer = { ok: boolean; status: number; body: string; withheld?: boolean };
const failure = (body: string, status = 0): AppAnswer => ({ ok: false, status, body });
const unconfirmed = "The server did not confirm the outcome. Do not retry automatically.";
export const OWNER_REQUIRED = "Only the owner can use these app connections.";

/** A result turn keeps the original owner's executions, including any still awaiting a tap. */
export class AppsTurn {
  private readonly runs: Array<{
    args: AppPlan["json"];
    requestIds: Set<string>;
    confirmed: boolean;
    answer: Promise<AppAnswer>;
  }> = [];

  constructor(readonly senderId: string) {}

  async call(plan: AppPlan, requestId: string, send: () => Promise<AppAnswer>): Promise<AppAnswer> {
    if (plan.method === "GET") return send();
    const existing = this.runs.find(run =>
      (!run.confirmed || run.requestIds.has(requestId)) && isDeepStrictEqual(run.args, plan.json));
    if (existing) {
      existing.requestIds.add(requestId);
      return existing.answer;
    }

    const run = { args: plan.json, requestIds: new Set([requestId]), confirmed: false, answer: send() };
    this.runs.push(run);
    const result = await run.answer;
    // A new request may refresh a confirmed read. A denial, a lost reply
    // or an explicit "the action ran, result withheld" must never resubmit.
    run.confirmed = result.ok && !result.withheld;
    return result;
  }
}

function signatureHeaders(assistantId: number, method: string, url: string, body: string) {
  const secret = process.env[`BGOS_ASSISTANT_SIGNING_KEY_${assistantId}`];
  if (!secret) throw new Error("Missing signing identity");
  const key = createPrivateKey({ key: Buffer.from(secret, "base64url"), format: "der", type: "pkcs8" });
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Invalid signing identity");
  const publicDer = createPublicKey(key).export({ format: "der", type: "spki" });
  const fingerprint = createHash("sha256").update(publicDer).digest("base64url");
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = randomUUID();
  const path = new URL(url).pathname.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  const digest = createHash("sha256").update(body).digest("hex");
  const canonical = ["BGOS-A2A-V1", method, path, assistantId, assistantId, "", digest, "", timestamp, nonce].join("\n");
  return {
    "X-Caller-Assistant-Id": String(assistantId),
    "x-bgos-a2a-key-id": `a${assistantId}.${fingerprint}`,
    "x-bgos-a2a-timestamp": timestamp,
    "x-bgos-a2a-nonce": nonce,
    "x-bgos-a2a-signature": "v1=" + sign(null, Buffer.from(canonical), key).toString("base64url"),
  };
}

function boundedReason(value: unknown, fallback: string): string {
  if (typeof value !== "string" || !value) return fallback;
  if (value.length <= 500) return value;
  return value.slice(0, 500).replace(/[\uD800-\uDBFF]$/, "");
}

/** Use the paired client for one signed request, including the full approval wait. */
export async function callConnectedApp(
  http: AxiosInstance,
  assistantId: number,
  senderId: string,
  plan: AppPlan,
): Promise<AppAnswer> {
  if (!Number.isInteger(assistantId) || assistantId < 1 || assistantId > 2147483647) {
    return failure("This agent needs a valid assistant id.");
  }
  const url = `app-connections/agents/${assistantId}${plan.path}`;
  const data = plan.json === null ? undefined : JSON.stringify(plan.json);
  let signature;
  try {
    signature = signatureHeaders(assistantId, plan.method, http.getUri({ url }), data ?? "");
  } catch {
    return failure("This computer needs a signing identity for this agent to use connected apps.");
  }

  const execute = plan.method === "POST";
  const timeout = execute ? 135_000 : 30_000;
  try {
    const response = await http.request<string>({
      url, method: plan.method, params: plan.params, data,
      headers: { ...signature, "X-BGOS-Acting-User": senderId },
      timeout,
      signal: AbortSignal.timeout(timeout),
      maxRedirects: 0,
      validateStatus: () => true,
      responseType: "text",
    });
    const { status } = response;
    if (status < 200 || status >= 300) {
      let reason: unknown;
      try {
        reason = JSON.parse(response.data)?.message;
      } catch {
        // A proxy or an empty error body carries no server refusal sentence.
      }
      let text = `HTTP ${status}. ${boundedReason(reason, "The connected app request failed.")}`;
      if (execute && status === 403 && reason === "The approval timed out.") {
        text += " Nothing ran. Do not retry automatically.";
      }
      if (execute && status >= 500) text += " " + unconfirmed;
      return failure(text, status);
    }
    const result = JSON.parse(response.data);
    if (execute && result?.successful === false) {
      return failure(boundedReason(result.error, "The app could not complete this action."), status);
    }
    if (execute && result?.successful !== true) return failure(unconfirmed, status);
    return { ok: true, status, body: JSON.stringify(result), withheld: result?.data?.withheld === true };
  } catch {
    return failure(execute ? unconfirmed : "The connected app service could not return a result.");
  }
}

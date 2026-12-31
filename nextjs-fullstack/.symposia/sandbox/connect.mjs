// #sandbox/connect — use the tools the app's owner connected (Gmail, Slack, Jira...), with no key to set up. Server code only.
//
//     import { callTool, ConnectError } from "#sandbox/connect";
//
//     try { const mails = await callTool("gmail", "GMAIL_FETCH_EMAILS", { max_results: 5 }); }
//     catch (error) { if (error instanceof ConnectError) { /* error.message is safe to show a visitor */ } }
//
// The Node twin of sandbox_connect.py. The owner connects a tool once on the Connectors page and every app they build can use it;
// until then the call is refused with a message that says what to do. It works in Preview and in a published app; a published app
// uses the owner's tools for everyone who opens it. Never call it from browser code, and never put a token or key in the app.
import { appRequire } from "./_server.mjs";

const UNAVAILABLE = "Connected tools are not available to this app yet";
let cached = { url: "", token: "", until: 0 };

export class ConnectError extends Error {
  constructor(message, status) { super(message); this.name = "ConnectError"; this.status = status; }
}

// Container Apps' identity endpoint gives the app's managed identity a token meant for Foundry's Entra audience.
async function azureToken() {
  const audience = (process.env.SYMPOSIA_CONNECT_AUDIENCE || "").trim();
  if (!audience) throw new ConnectError(UNAVAILABLE);
  const query = new URLSearchParams({ resource: audience, "api-version": "2019-08-01" });
  if (process.env.AZURE_CLIENT_ID) query.set("client_id", process.env.AZURE_CLIENT_ID);
  const response = await fetch(process.env.IDENTITY_ENDPOINT + "?" + query, {
    headers: { "X-IDENTITY-HEADER": process.env.IDENTITY_HEADER || "" }, signal: AbortSignal.timeout(5000),
  }).catch(() => null);
  const body = response?.ok ? await response.json().catch(() => null) : null;
  if (!body?.access_token) throw new ConnectError(UNAVAILABLE);
  const expires = Number(body.expires_on) * 1000 - 5 * 60_000;
  return { token: body.access_token, until: Math.min(Date.now() + 50 * 60_000, Number.isFinite(expires) ? expires : Infinity) };
}

// AWS gives the app's role a token meant for Foundry, signed by the account's own issuer.
async function awsToken() {
  try {
    const { STSClient, GetWebIdentityTokenCommand } = appRequire("@aws-sdk/client-sts");
    const sts = new STSClient({ region: process.env.SYMPOSIA_AWS_REGION });
    return (await sts.send(new GetWebIdentityTokenCommand({ Audience: [process.env.SYMPOSIA_CONNECT_AUDIENCE], SigningAlgorithm: "RS256", DurationSeconds: 300 }))).WebIdentityToken;
  } catch {
    throw new ConnectError(UNAVAILABLE);
  }
}

// A preview carries a token; a published app asks its cloud for a short-lived identity token (Google: made for this address).
async function credential(url) {
  if (process.env.SYMPOSIA_CONNECT_TOKEN) return process.env.SYMPOSIA_CONNECT_TOKEN;
  if (cached.url === url && Date.now() < cached.until) return cached.token;
  if (process.env.SYMPOSIA_CONNECT_IDENTITY === "aws") {
    // Five minutes: a token may not outlive the role's own sign-in, which can be that close to its renewal.
    cached = { url, token: await awsToken(), until: Date.now() + 4 * 60_000 };
    return cached.token;
  }
  if (process.env.IDENTITY_ENDPOINT) return (cached = { url, ...(await azureToken()) }).token;
  const metadata = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=" + encodeURIComponent(url);
  const response = await fetch(metadata, { headers: { "Metadata-Flavor": "Google" }, signal: AbortSignal.timeout(5000) }).catch(() => null);
  if (!response?.ok) throw new ConnectError(UNAVAILABLE);
  cached = { url, token: await response.text(), until: Date.now() + 50 * 60_000 };
  return cached.token;
}

async function send(path, body) {
  const url = (process.env.SYMPOSIA_CONNECT_URL || "").trim().replace(/\/+$/, "");
  if (!url) throw new ConnectError(UNAVAILABLE);
  const token = await credential(url);
  const response = await fetch(url + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(75_000),
  }).catch(() => null);
  if (!response) throw new ConnectError("The connected tool request failed.");
  if (response.ok) return response.json().catch(() => { throw new ConnectError("The connected tool request failed."); });
  const reason = await response.json().then((b) => b?.error, () => undefined);
  throw new ConnectError(typeof reason === "string" && reason ? reason.slice(0, 400) : `The connected tool request failed (${response.status}).`, response.status);
}

/** Run one tool of a connected app and return its result (JSON, as the tool gives it). For a tool that changes something, pass the same `idempotencyKey` on a retry and it runs once. */
export async function callTool(integration, tool, input, { idempotencyKey } = {}) {
  const out = await send("/call", { integration, tool, ...(input === undefined ? {} : { input }), ...(idempotencyKey === undefined ? {} : { idempotencyKey: String(idempotencyKey) }) });
  if (!out || !("output" in out)) throw new ConnectError("The connected tool's answer could not be read.");
  return out.output;
}

/** The tools this app may use right now: [{ integration, name, read, write }]. */
export async function availableTools() {
  const out = await send("/tools");
  if (!Array.isArray(out?.tools)) throw new ConnectError("The connected tools could not be read.");
  return out.tools;
}

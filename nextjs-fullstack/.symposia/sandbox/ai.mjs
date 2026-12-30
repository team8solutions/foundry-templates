// #sandbox/ai — ask the AI your company chose, with no key to set up. Server code only.
//
//     import { ask, AIError } from "#sandbox/ai";
//
//     try { const answer = await ask("Suggest a recipe using rice and eggs", { system: "You are a friendly cook." }); }
//     catch (error) { if (error instanceof AIError) { /* error.message is safe to show a visitor */ } }
//
// The Node twin of sandbox_ai.py. It works the same in Preview and in the published app: calls go through
// the platform's gateway, use the AI provider and models your company allows, and count against your
// budget. Never call it from browser code, and never put an AI provider's key in the app.
import { appRequire, node } from "./_server.mjs";

const UNAVAILABLE = "AI is available only in Foundry previews and published apps";

export class AIError extends Error {
  constructor(message, status) { super(message); this.name = "AIError"; this.status = status; }
}

let cached = { token: "", until: 0 };
let config;
let configAt = 0;
const CONFIG_MS = 5 * 60_000;

function base() {
  const url = (process.env.SYMPOSIA_AI_URL || "").trim().replace(/\/+$/, "");
  if (!url) throw new AIError(UNAVAILABLE);
  return url;
}

// A preview carries a gateway token; a published app asks its cloud for a short-lived identity token.
// Container Apps' identity endpoint gives the app's managed identity a token meant for the gateway's Entra audience.
async function azureToken() {
  const audience = (process.env.SYMPOSIA_AI_AUDIENCE || "").trim();
  if (!audience) throw new AIError(UNAVAILABLE);
  const query = new URLSearchParams({ resource: audience, "api-version": "2019-08-01" });
  if (process.env.AZURE_CLIENT_ID) query.set("client_id", process.env.AZURE_CLIENT_ID);
  const response = await fetch(process.env.IDENTITY_ENDPOINT + "?" + query, {
    headers: { "X-IDENTITY-HEADER": process.env.IDENTITY_HEADER || "" }, signal: AbortSignal.timeout(5000),
  }).catch(() => null);
  const body = response?.ok ? await response.json().catch(() => null) : null;
  if (!body?.access_token) throw new AIError(UNAVAILABLE);
  const expires = Number(body.expires_on) * 1000 - 5 * 60_000;
  return { token: body.access_token, until: Math.min(Date.now() + 50 * 60_000, Number.isFinite(expires) ? expires : Infinity) };
}

async function credential(url) {
  if (process.env.SYMPOSIA_AI_TOKEN) return process.env.SYMPOSIA_AI_TOKEN;
  if (Date.now() < cached.until) return cached.token;
  if (process.env.SYMPOSIA_AI_IDENTITY === "aws") {
    // Five minutes: a token may not outlive the role's own sign-in, which can be that close to its renewal.
    cached = { token: await awsToken(url), until: Date.now() + 4 * 60_000 };
    return cached.token;
  }
  if (process.env.IDENTITY_ENDPOINT) return (cached = await azureToken()).token;
  const metadata = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=" + encodeURIComponent(url);
  const response = await fetch(metadata, { headers: { "Metadata-Flavor": "Google" }, signal: AbortSignal.timeout(5000) }).catch(() => null);
  if (!response?.ok) throw new AIError(UNAVAILABLE);
  cached = { token: await response.text(), until: Date.now() + 50 * 60_000 };
  return cached.token;
}

async function awsToken(url) {
  try {
    const { STSClient, GetWebIdentityTokenCommand } = appRequire("@aws-sdk/client-sts");
    const sts = new STSClient({ region: process.env.SYMPOSIA_AWS_REGION });
    return (await sts.send(new GetWebIdentityTokenCommand({ Audience: [url], SigningAlgorithm: "RS256", DurationSeconds: 300 }))).WebIdentityToken;
  } catch {
    throw new AIError(UNAVAILABLE);
  }
}

async function call(path, body, visitor) {
  const url = base();
  const headers = { authorization: "Bearer " + await credential(url), "content-type": "application/json" };
  if (visitor) headers["x-symposia-visitor"] = node("crypto").createHash("sha256").update(String(visitor)).digest("hex").slice(0, 32);
  const response = await fetch(url + path, {
    method: body === undefined ? "GET" : "POST", headers,
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(120_000),
  }).catch(() => null);
  if (!response) throw new AIError("The AI request failed.");
  if (response.ok) return response.json().catch(() => { throw new AIError("The AI request failed."); });
  if (response.status === 403 || response.status === 429 || response.headers.get("x-symposia-visitor-safe")) {
    const reason = await response.json().then((b) => b?.error?.message, () => undefined);
    throw new AIError(typeof reason === "string" && reason ? reason.slice(0, 300) : "This app has reached its AI limit for now.");
  }
  if (response.status === 409) {
    const reason = await response.json().then((b) => b?.error?.message, () => undefined);
    throw new AIError(typeof reason === "string" && reason ? reason.slice(0, 300) : "The AI request failed (409).", 409);
  }
  throw new AIError(`The AI request failed (${response.status}).`, response.status);
}

// A published app asks the gateway which request format and default model the company uses, again every few minutes (the company can
// change its provider or model while the app runs); a preview is told.
async function published() {
  if (process.env.SYMPOSIA_AI_TOKEN) return {};
  if (config && Date.now() - configAt > CONFIG_MS) {
    const stale = config;
    config = call("/v1/app/config").catch(() => stale);
    configAt = Date.now();
  }
  if (!config) {
    config = call("/v1/app/config").catch((error) => { config = undefined; throw error; });
    configAt = Date.now();
  }
  return config;
}

/** Send one question and return the answer as text. `visitor` is your own user id, hashed and used only to share the app's rate limit. */
export async function ask(prompt, options = {}) {
  try {
    return await run(prompt, options);
  } catch (error) {
    // The company changed its AI provider while this app ran: ask again which format and model to use, once.
    if (error?.status !== 409 || process.env.SYMPOSIA_AI_TOKEN) throw error;
    config = undefined;
    return run(prompt, options);
  }
}

async function run(prompt, { system, model, maxTokens = 1024, visitor } = {}) {
  model ||= process.env.SYMPOSIA_AI_MODEL || "default";  // "default": the gateway gives it the model the owner chose, as it changes
  const wire = process.env.SYMPOSIA_AI_WIRE || (await published()).wire || "messages";
  if (wire === "chat") {
    const messages = [...(system ? [{ role: "system", content: system }] : []), { role: "user", content: prompt }];
    const out = await call("/v1/chat/completions", { model, max_tokens: maxTokens, messages }, visitor);
    const text = out?.choices?.[0]?.message?.content;
    if (typeof text !== "string") throw new AIError("The AI answer could not be read.");
    return text;
  }
  const body = { model, max_tokens: maxTokens, messages: [{ role: "user", content: prompt }], ...(system ? { system } : {}) };
  const out = await call("/v1/messages", body, visitor);
  if (!Array.isArray(out?.content)) throw new AIError("The AI answer could not be read.");
  return out.content.filter((block) => block.type === "text").map((block) => block.text).join("");
}

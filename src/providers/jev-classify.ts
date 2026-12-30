/**
 * Streamlined System One classifier tool (`jev_classify`) for `run_plan`.
 * - Exposed as `plan_only` (`readOnly: true`); never bloats eager top-level tools.
 * - Supports only `bool` (wire `noul`) and `choice` (no `score` mode).
 * - Built-in fail-closed `uncertain` verdict (default gray band 0.25-0.75).
 */
import type { ExecContext, ToolSpec, UnifiedReceipt } from "../types.ts";

const DEFAULT_MODEL = "typesafe/jev-latest";
const DEFAULT_TIMEOUT_MS = 8_000;
const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_MIN_CONFIDENCE = 0.75;
const MAX_RECEIPT_TEXT_CHARS = 12_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const DEFAULT_UNCERTAIN_CRITERION =
  "Evidence is insufficient, ambiguous, or unrelated; none of the other options clearly applies.";

export interface JevClassifyOptions {
  url?: string;
  model?: string;
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clampTimeoutMs(raw: unknown, fallback = DEFAULT_TIMEOUT_MS): number {
  const num = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  if (typeof num !== "number" || !Number.isFinite(num)) return fallback;
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.round(num)));
}

function redactSecret(text: string, secret: string): string {
  if (!secret) return text;
  return text.split(secret).join("[redacted]");
}

function truncateHeadTail(text: string, maxChars = MAX_RECEIPT_TEXT_CHARS): string {
  if (text.length <= maxChars) return text;
  const marker = `\n...[truncated ${text.length - maxChars} chars]...\n`;
  const keep = Math.max(0, maxChars - marker.length);
  const head = Math.ceil(keep / 2);
  const tail = Math.floor(keep / 2);
  return `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`;
}

/** Validate System One endpoint URL: HTTPS required, HTTP allowed only for loopback hosts. */
export function validateJevUrl(rawUrl: string): { ok: boolean; url?: URL; error?: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: "Invalid AGY_FAST_JEV_URL (malformed URL)" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "AGY_FAST_JEV_URL must not embed credentials" };
  }
  const isLoopback = LOOPBACK_HOSTS.has(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    return { ok: false, error: "AGY_FAST_JEV_URL must use HTTPS (HTTP allowed only for loopback hosts)" };
  }
  return { ok: true, url: parsed };
}

/** Static validation for `jev_classify` criteria (shared between pre-flight and execute). */
export function validateJevCriteria(mode: unknown, criteria: unknown): { ok: boolean; error?: string } {
  if (mode !== "bool" && mode !== "choice") {
    return { ok: false, error: "mode must be 'bool' or 'choice'" };
  }
  if (!isPlainObject(criteria)) {
    return { ok: false, error: "criteria must be a non-null JSON object" };
  }
  const keys = Object.keys(criteria);
  for (const key of keys) {
    const val = criteria[key];
    if (typeof val !== "string" || val.trim().length === 0) {
      return { ok: false, error: `criteria.${key} must be a non-empty string` };
    }
  }
  if (mode === "bool") {
    if (keys.length !== 2 || !Object.hasOwn(criteria, "true") || !Object.hasOwn(criteria, "false")) {
      return { ok: false, error: "bool mode requires criteria with exact keys 'true' and 'false'" };
    }
    return { ok: true };
  }
  const concreteKeys = keys.filter((k) => k !== "uncertain");
  if (concreteKeys.length < 1) {
    return { ok: false, error: "choice mode requires at least 1 non-'uncertain' criterion" };
  }
  return { ok: true };
}

export function isJevConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  const url = (env.AGY_FAST_JEV_URL ?? "").trim();
  return url.length > 0;
}

function failReceipt(message: string): UnifiedReceipt {
  return { ok: false, return_code: 1, stdout: "", stderr: message };
}

function buildCombinedSignal(caller: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return caller ? AbortSignal.any([caller, timeout]) : timeout;
}

function normalizeState(
  rawState: unknown,
  fromStep: string | undefined,
  ctx: ExecContext,
): { ok: true; state: Record<string, unknown> } | { ok: false; error: string } {
  const state: Record<string, unknown> = isPlainObject(rawState) ? structuredClone(rawState) : {};
  if (fromStep !== undefined) {
    const prev = ctx.stepReceipts?.get(fromStep);
    if (!prev) {
      return { ok: false, error: `fromStep '${fromStep}' has no recorded receipt` };
    }
    const prevPayload: Record<string, unknown> = {
      ok: prev.ok,
      return_code: prev.return_code,
      stdout: truncateHeadTail(prev.stdout ?? ""),
      stderr: prev.stderr === null ? null : truncateHeadTail(prev.stderr),
    };
    if (prev.json !== undefined) {
      prevPayload.json = prev.json;
    }
    state.prev_receipt = prevPayload;
  }
  if (Object.keys(state).length === 0) {
    return { ok: false, error: "jev_classify requires 'fromStep' or a non-empty 'state' object" };
  }
  return { ok: true, state };
}

export function createJevClassifyTool(options: JevClassifyOptions = {}): ToolSpec {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  return {
    name: "jev_classify",
    description:
      "Classify a previous step receipt (`fromStep`) or literal `state` using a System One classifier (`bool` or `choice` only; fail-closed `uncertain` verdict in the gray band).",
    expose: "plan_only",
    readOnly: true,
    inputSchema: {
      type: "object",
      required: ["mode", "instructions", "criteria"],
      additionalProperties: false,
      properties: {
        mode: { type: "string", enum: ["bool", "choice"] },
        instructions: { type: "string", minLength: 1 },
        criteria: {
          type: "object",
          additionalProperties: { type: "string", minLength: 1 },
        },
        fromStep: { type: "string", pattern: "^[A-Za-z0-9_-]{1,24}$" },
        state: { type: "object" },
        minConfidence: { type: "number", minimum: 0.51, maximum: 0.99 },
        timeoutMs: { type: "integer", minimum: MIN_TIMEOUT_MS, maximum: MAX_TIMEOUT_MS },
      },
    },
    async execute(args: Record<string, unknown>, ctx: ExecContext): Promise<UnifiedReceipt> {
      const rawUrl = (options.url ?? env.AGY_FAST_JEV_URL ?? "").trim();
      if (!rawUrl) {
        return failReceipt("AGY_FAST_JEV_URL is not configured");
      }
      const urlRes = validateJevUrl(rawUrl);
      if (!urlRes.ok || !urlRes.url) {
        return failReceipt(urlRes.error ?? "Invalid AGY_FAST_JEV_URL");
      }

      const model = (options.model ?? env.AGY_FAST_JEV_MODEL ?? "").trim() || DEFAULT_MODEL;
      const apiKey = (options.apiKey ?? env.AGY_FAST_JEV_API_KEY ?? "").trim();
      const defaultTimeout = options.timeoutMs !== undefined
        ? clampTimeoutMs(options.timeoutMs)
        : clampTimeoutMs(env.AGY_FAST_JEV_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
      const timeoutMs = args.timeoutMs !== undefined ? clampTimeoutMs(args.timeoutMs, defaultTimeout) : defaultTimeout;
      const minConfidence = typeof args.minConfidence === "number" && Number.isFinite(args.minConfidence)
        ? Math.max(0.51, Math.min(0.99, args.minConfidence))
        : DEFAULT_MIN_CONFIDENCE;

      const mode = args.mode;
      const instructions = typeof args.instructions === "string" ? args.instructions.trim() : "";
      if (!instructions) return failReceipt("instructions must be a non-empty string");

      const critCheck = validateJevCriteria(mode, args.criteria);
      if (!critCheck.ok) return failReceipt(critCheck.error ?? "invalid criteria");
      const rawCriteria = args.criteria as Record<string, string>;

      const fromStep = typeof args.fromStep === "string" ? args.fromStep : undefined;
      const stateRes = normalizeState(args.state, fromStep, ctx);
      if (!stateRes.ok) return failReceipt(stateRes.error);

      let wireCriteria: Record<string, string>;
      let wireQuestion: Record<string, unknown>;
      if (mode === "bool") {
        wireCriteria = { true: rawCriteria.true, false: rawCriteria.false };
        wireQuestion = {
          type: "noul",
          instructions,
          criteria: wireCriteria,
        };
      } else {
        wireCriteria = Object.hasOwn(rawCriteria, "uncertain")
          ? { ...rawCriteria }
          : { ...rawCriteria, uncertain: DEFAULT_UNCERTAIN_CRITERION };
        wireQuestion = {
          type: "choice",
          instructions,
          criteria: wireCriteria,
        };
      }

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json",
      };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

      const body = JSON.stringify({
        model,
        state: stateRes.state,
        questions: { q: wireQuestion },
      });

      let response: Response;
      try {
        response = await fetchImpl(urlRes.url, {
          method: "POST",
          headers,
          body,
          redirect: "error",
          signal: buildCombinedSignal(ctx.signal, timeoutMs),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return failReceipt(`jev_classify request failed: ${redactSecret(msg, apiKey)}`);
      }

      if (!response.ok) {
        await response.arrayBuffer().catch(() => undefined);
        return failReceipt(`jev_classify HTTP ${response.status}`);
      }

      let payload: unknown;
      try {
        payload = await response.json();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return failReceipt(`jev_classify invalid JSON response: ${redactSecret(msg, apiKey)}`);
      }

      if (!isPlainObject(payload) || !isPlainObject(payload.answers)) {
        return failReceipt("jev_classify response missing answers object");
      }
      const answer = payload.answers.q;
      if (!isPlainObject(answer)) {
        return failReceipt("jev_classify response missing answers.q");
      }
      const resolvedModel = typeof payload.model === "string" && payload.model.trim() ? payload.model.trim() : model;

      let resultObj: Record<string, unknown>;
      if (mode === "bool") {
        const p = answer.noul;
        if (answer.type !== "noul" || typeof p !== "number" || !Number.isFinite(p) || p < 0 || p > 1) {
          return failReceipt("jev_classify invalid bool/noul answer");
        }
        const raw = p >= 0.5 ? "true" : "false";
        const verdict = p >= minConfidence ? "true" : p <= 1 - minConfidence ? "false" : "uncertain";
        resultObj = {
          verdict,
          raw,
          confidence: Number(Math.max(p, 1 - p).toFixed(4)),
          confident: verdict !== "uncertain",
          probability: p,
          probabilities: { true: p, false: Number((1 - p).toFixed(6)) },
          model: resolvedModel,
        };
      } else {
        const choice = answer.choice;
        const confidence = answer.confidence;
        if (
          answer.type !== "choice" ||
          typeof choice !== "string" ||
          !Object.hasOwn(wireCriteria, choice) ||
          typeof confidence !== "number" ||
          !Number.isFinite(confidence) ||
          confidence < 0 ||
          confidence > 1
        ) {
          return failReceipt("jev_classify invalid choice answer");
        }
        const confident = choice !== "uncertain" && confidence >= minConfidence;
        const verdict = confident ? choice : "uncertain";
        resultObj = {
          verdict,
          raw: choice,
          confidence: Number(confidence.toFixed(4)),
          confident,
          ...(isPlainObject(answer.probabilities) ? { probabilities: answer.probabilities } : {}),
          model: resolvedModel,
        };
      }

      return {
        ok: true,
        return_code: 0,
        stdout: JSON.stringify(resultObj),
        stderr: null,
        json: resultObj,
      };
    },
  };
}

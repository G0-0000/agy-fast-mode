/**
 * Dynamic loader and transport pool manager for @cortexkit/aft-bridge.
 * Keeps aft-agy free of bundled native binaries and heavy runtime deps.
 */
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export type EditMode = "hashline" | "default";
export type OutsideProjectPolicy = "allow" | "ask_to_change" | "ask" | "refuse";
export type PathAccessKind = "read" | "write";

export interface ConfigTier {
  tier: "user" | "project";
  source: string;
  doc: string;
}

export interface AftToolCallResult {
  text?: string;
  success: boolean;
  code?: string;
  message?: string;
  asks?: unknown;
  [key: string]: unknown;
}

export interface AftProjectTransportLike {
  send(
    command: string,
    params?: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
}

export interface AftTransportPoolLike {
  toolCall(
    projectRoot: string,
    runtime: { sessionID?: string },
    name: string,
    rawArgs?: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<AftToolCallResult>;
  getBridge(projectRoot: string): AftProjectTransportLike;
  shutdown(): Promise<void>;
}

interface LoggerLike {
  log(message: string, meta?: unknown): void;
  debug?(message: string, meta?: unknown): void;
  info?(message: string, meta?: unknown): void;
  warn(message: string, meta?: unknown): void;
  error(message: string, meta?: unknown): void;
}

interface AftBridgeModule {
  createAftTransportPool(opts: Record<string, unknown>): Promise<AftTransportPoolLike>;
  stripJsoncSymbols?(input: string): string;
  findBinary?(): Promise<string | null>;
  readConfigTiers?(opts: { userConfigPath: string; projectConfigPath: string }): ConfigTier[];
  resolveCortexKitUserConfigReadPath?(): string;
  resolveProjectConfigReadPath?(projectDirectory: string): string;
  resolveCortexKitStorageRoot?(): string;
  setActiveLogger?(logger: LoggerLike): void;
  timeoutForCommand?(command: string): number | undefined;
  formatForegroundResult?(data: Record<string, unknown>): string;
  isTerminalStatus?(status: unknown): boolean;
  decodeFileUrl?(target: string): string;
}

export interface UserAftSettings {
  editMode: EditMode;
  outsideProject: OutsideProjectPolicy;
  subcConnectionFile?: string;
  disabledTools?: string[];
  disableIndexes: boolean;
  revisionReads: boolean;
  githubRead: boolean;
  githubReadExplicit?: boolean;
}

export function isGithubResourcePath(target: string): boolean {
  return /^(issue|pr):\/\//i.test(target.trim());
}

const HARNESS_ID = "mcp:aft-agy";
const MAX_OUTSIDE_PERMISSION_ROUNDS = 8;
const MAX_EXPIRED_REASKS_PER_PATH = 2;
const DEFAULT_FALLBACK_TIMEOUT_MS = 30_000;
const FALLBACK_COMMAND_TIMEOUTS: Record<string, number> = {
  callgraph: 75_000,
  search: 60_000,
  grep: 60_000,
  outline: 60_000,
  zoom: 60_000,
  ast_search: 60_000,
  ast_replace: 60_000,
  safety: 60_000,
  inspect: 60_000,
};
const FALLBACK_TERMINAL_STATUSES = new Set([
  "completed",
  "failed",
  "killed",
  "timed_out",
  "fate_unknown",
]);

function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function isTruthyEnv(value: string | undefined): boolean {
  const norm = (value ?? "").trim().toLowerCase();
  return norm === "1" || norm === "true";
}

function isFalsyEnv(value: string | undefined): boolean {
  const norm = (value ?? "").trim().toLowerCase();
  return norm === "0" || norm === "false";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function formatMeta(meta: unknown): string {
  if (meta === undefined || meta === null) return "";
  if (typeof meta === "string") return meta ? ` ${meta}` : "";
  try {
    return ` ${JSON.stringify(meta)}`;
  } catch {
    return ` ${String(meta)}`;
  }
}

export function fallbackDecodeFileUrl(target: string): string {
  if (!/^file:/i.test(target)) return target;
  let rest = target.replace(/^file:/i, "");
  if (rest.startsWith("//localhost/")) {
    rest = rest.slice("//localhost".length);
  } else if (rest.startsWith("///")) {
    rest = rest.slice(2);
  } else if (rest.startsWith("//")) {
    return target;
  }
  const bytes: number[] = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "%" && i + 2 < rest.length) {
      const hex = rest.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        bytes.push(Number.parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    const chBytes = Buffer.from(rest[i], "utf8");
    for (const b of chBytes) bytes.push(b);
  }
  return Buffer.from(bytes).toString("utf8");
}

export function resolveUserConfigPath(): string {
  if (process.platform === "win32" && process.env.APPDATA) {
    return path.join(process.env.APPDATA, "cortexkit", "aft.jsonc");
  }
  const xdg = (process.env.XDG_CONFIG_HOME ?? "").trim();
  if (xdg) return path.join(xdg, "cortexkit", "aft.jsonc");
  return path.join(os.homedir(), ".config", "cortexkit", "aft.jsonc");
}

function stripJsoncFallback(raw: string): string {
  // Strip line/block comments outside quoted strings and trailing commas.
  let out = "";
  let inStr = false;
  let escape = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inStr) {
      out += ch;
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === "\"") inStr = false;
      continue;
    }
    if (ch === "\"") {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < raw.length && raw[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

function parseJsoncText(raw: string, stripFn?: (input: string) => string): Record<string, unknown> | null {
  try {
    const stripped = stripFn ? stripFn(raw) : stripJsoncFallback(raw);
    const parsed = JSON.parse(stripped);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseJsoncFile(filePath: string, stripFn?: (input: string) => string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try {
    return parseJsoncText(readFileSync(filePath, "utf8"), stripFn);
  } catch {
    return null;
  }
}

export function resolveBridgePath(): string {
  const explicit = (process.env.AFT_AGY_BRIDGE_PATH ?? "").trim();
  if (explicit) return path.resolve(expandHome(explicit));
  const candidates = [
    path.join(os.homedir(), ".pi", "agent", "npm", "node_modules", "@cortexkit", "aft-bridge", "dist", "index.js"),
    path.join(process.cwd(), "node_modules", "@cortexkit", "aft-bridge", "dist", "index.js"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error(
    `Could not locate @cortexkit/aft-bridge. Set AFT_AGY_BRIDGE_PATH to .../dist/index.js (checked: ${candidates.join(", ")})`,
  );
}

export function resolveDefaultBinaryPath(): string | null {
  const explicit = (process.env.AFT_AGY_BIN ?? "").trim();
  if (explicit) {
    const resolved = path.resolve(expandHome(explicit));
    if (!existsSync(resolved)) {
      throw new Error(`AFT_AGY_BIN does not exist: ${resolved}`);
    }
    return resolved;
  }
  const candidates = [
    path.join(os.homedir(), ".pi", "agent", "npm", "node_modules", ".bin", "aft"),
    path.join(
      os.homedir(),
      ".pi",
      "agent",
      "npm",
      "node_modules",
      "@cortexkit",
      `aft-${process.platform}-${process.arch}`,
      "bin",
      process.platform === "win32" ? "aft.exe" : "aft",
    ),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function parseOutsideProjectPolicy(value: string): OutsideProjectPolicy | undefined {
  if (value === "allow" || value === "ask_to_change" || value === "ask" || value === "refuse") {
    return value;
  }
  return undefined;
}

export function loadUserSettings(stripFn?: (input: string) => string): UserAftSettings {
  const parsed = parseJsoncFile(resolveUserConfigPath(), stripFn) ?? {};
  const envEdit = (process.env.AFT_AGY_EDIT_MODE ?? "").trim().toLowerCase();
  const cfgEdit = typeof parsed.edit_mode === "string" ? parsed.edit_mode.trim().toLowerCase() : "";
  const editMode: EditMode =
    envEdit === "hashline" || envEdit === "default"
      ? envEdit
      : cfgEdit === "hashline"
        ? "hashline"
        : "default";

  const envOutside = (process.env.AFT_AGY_OUTSIDE_PROJECT ?? "").trim().toLowerCase();
  const fileAccess = isRecord(parsed.file_access) ? parsed.file_access : {};
  const cfgOutside = typeof fileAccess.outside_project === "string"
    ? fileAccess.outside_project.trim().toLowerCase()
    : "";
  const outsideProject: OutsideProjectPolicy =
    parseOutsideProjectPolicy(envOutside) ??
    parseOutsideProjectPolicy(cfgOutside) ??
    "ask";

  const envSubc = (process.env.AFT_AGY_SUBC_CONNECTION_FILE ?? "").trim();
  const subcObj = isRecord(parsed.subc) ? parsed.subc : {};
  const cfgSubc = typeof subcObj.connection_file === "string" ? subcObj.connection_file.trim() : "";
  const subcRaw = envSubc || cfgSubc;
  const subcConnectionFile = subcRaw ? path.resolve(expandHome(subcRaw)) : undefined;

  const disableIndexes = isTruthyEnv(process.env.AFT_AGY_DISABLE_INDEXES);
  const enableAll = isTruthyEnv(process.env.AFT_AGY_ENABLE_ALL);

  const disabledTools = enableAll
    ? []
    : Array.isArray(parsed.disabled_tools)
      ? parsed.disabled_tools.filter((x): x is string => typeof x === "string")
      : undefined;

  const envRev = process.env.AFT_AGY_REVISION_READS;
  const revisionReads = isTruthyEnv(envRev)
    ? true
    : isFalsyEnv(envRev)
      ? false
      : parsed.revision_reads === true;

  const envGithubRead = process.env.AFT_AGY_GITHUB_READ;
  const githubObj = isRecord(parsed.github) ? parsed.github : {};
  const githubReadExplicit = isTruthyEnv(envGithubRead) || isFalsyEnv(envGithubRead);
  const githubRead = isTruthyEnv(envGithubRead)
    ? true
    : isFalsyEnv(envGithubRead)
      ? false
      : githubObj.read === true || githubObj.write === true;

  return { editMode, outsideProject, subcConnectionFile, disabledTools, disableIndexes, revisionReads, githubRead, githubReadExplicit };
}

function readConfigTiersFallback(userConfigPath: string, projectConfigPath: string): ConfigTier[] {
  const tiers: ConfigTier[] = [];
  if (existsSync(userConfigPath)) {
    try {
      tiers.push({
        tier: "user",
        source: path.resolve(userConfigPath),
        doc: readFileSync(userConfigPath, "utf8"),
      });
    } catch {
      /* ignore unreadable user config */
    }
  }
  if (existsSync(projectConfigPath)) {
    try {
      tiers.push({
        tier: "project",
        source: path.resolve(projectConfigPath),
        doc: readFileSync(projectConfigPath, "utf8"),
      });
    } catch {
      /* ignore unreadable project config */
    }
  }
  return tiers;
}

export function buildConfigTiersForRoot(opts: {
  mod?: Pick<
    AftBridgeModule,
    "readConfigTiers" | "stripJsoncSymbols" | "resolveCortexKitUserConfigReadPath" | "resolveProjectConfigReadPath"
  >;
  projectRoot: string;
  editMode: EditMode;
  outsideProject: OutsideProjectPolicy;
  disabledTools?: string[];
  disableIndexes: boolean;
  githubRead?: boolean;
}): { userConfigPath: string; tiers: ConfigTier[] } {
  const userConfigPath = opts.mod?.resolveCortexKitUserConfigReadPath?.() ?? resolveUserConfigPath();
  const projectConfigPath =
    opts.mod?.resolveProjectConfigReadPath?.(opts.projectRoot) ??
    path.join(opts.projectRoot, ".cortexkit", "aft.jsonc");

  const loaded = typeof opts.mod?.readConfigTiers === "function"
    ? opts.mod.readConfigTiers({ userConfigPath, projectConfigPath })
    : readConfigTiersFallback(userConfigPath, projectConfigPath);
  const tiers: ConfigTier[] = Array.isArray(loaded)
    ? loaded.map((t) => ({ tier: t.tier, source: t.source, doc: t.doc }))
    : [];

  const userIdx = tiers.findIndex((t) => t.tier === "user");
  const existingUserDoc = userIdx >= 0 ? tiers[userIdx].doc : "";
  const parsedUser = existingUserDoc ? (parseJsoncText(existingUserDoc, opts.mod?.stripJsoncSymbols) ?? {}) : {};
  const existingFileAccess = isRecord(parsedUser.file_access) ? parsedUser.file_access : {};
  const existingIndexes = isRecord(parsedUser.indexes) ? parsedUser.indexes : {};

  const mergedUser: Record<string, unknown> = {
    ...parsedUser,
    edit_mode: opts.editMode,
    file_access: {
      ...existingFileAccess,
      outside_project: opts.outsideProject,
    },
    disabled_tools: opts.disabledTools ?? [],
  };
  if (opts.disableIndexes) {
    mergedUser.indexes = {
      ...existingIndexes,
      trigram: false,
      semantic: false,
      callgraph: false,
    };
  }
  const existingGithub = isRecord(parsedUser.github) ? parsedUser.github : {};
  mergedUser.github = {
    ...existingGithub,
    ...(opts.githubRead !== undefined ? { read: opts.githubRead } : {}),
    write: false,
  };

  for (let i = 0; i < tiers.length; i++) {
    if (tiers[i].tier !== "project") continue;
    const parsedProj = parseJsoncText(tiers[i].doc, opts.mod?.stripJsoncSymbols);
    if (!isRecord(parsedProj) || !isRecord(parsedProj.github)) continue;
    if (parsedProj.github.write !== false || opts.githubRead === false) {
      tiers[i] = {
        ...tiers[i],
        doc: JSON.stringify({
          ...parsedProj,
          github: {
            ...parsedProj.github,
            ...(opts.githubRead === false ? { read: false } : {}),
            write: false,
          },
        }),
      };
    }
  }

  const nextUserTier: ConfigTier = {
    tier: "user",
    source: userIdx >= 0 ? tiers[userIdx].source : path.resolve(userConfigPath),
    doc: JSON.stringify(mergedUser),
  };

  if (userIdx >= 0) {
    tiers[userIdx] = nextUserTier;
  } else {
    tiers.unshift(nextUserTier);
  }

  return { userConfigPath, tiers };
}

export function buildPoolConfigOverrides(opts: {
  harness: string;
  storageDir?: string;
  userConfigPath: string;
  tiers: ConfigTier[];
  githubReadExplicit: boolean;
}): Record<string, unknown> {
  return {
    harness: opts.harness,
    ...(opts.storageDir ? { storage_dir: opts.storageDir } : {}),
    // AFT re-reads cortexkit_user_config_path from disk, overriding in-memory github.read.
    ...(!opts.githubReadExplicit ? { cortexkit_user_config_path: opts.userConfigPath } : {}),
    config: opts.tiers,
  };
}

function resolveRealPathWithAncestors(inputPath: string, maxHops = 40): string {
  let current = path.resolve(inputPath);
  const tail: string[] = [];
  for (;;) {
    let stat;
    try {
      stat = lstatSync(current);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return tail.length > 0 ? path.join(current, ...tail.reverse()) : current;
      }
      tail.push(path.basename(current));
      current = parent;
      continue;
    }

    try {
      const realBase = realpathSync(current);
      return tail.length > 0 ? path.join(realBase, ...tail.reverse()) : realBase;
    } catch {
      if (stat.isSymbolicLink() && maxHops > 0) {
        let linkTarget: string;
        try {
          linkTarget = readlinkSync(current);
        } catch {
          return tail.length > 0 ? path.join(current, ...tail.reverse()) : current;
        }
        const resolvedTarget = path.resolve(path.dirname(current), linkTarget);
        const nextPath = tail.length > 0 ? path.join(resolvedTarget, ...tail.reverse()) : resolvedTarget;
        return resolveRealPathWithAncestors(nextPath, maxHops - 1);
      }
      return tail.length > 0 ? path.join(current, ...tail.reverse()) : current;
    }
  }
}

export function isWithinRoot(targetPath: string, rootDir: string): boolean {
  const normRoot = resolveRealPathWithAncestors(rootDir);
  const normTarget = resolveRealPathWithAncestors(targetPath);
  const rel = path.relative(normRoot, normTarget);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function isOutsideAccessAsk(ask: unknown): ask is {
  kind?: string;
  grant_id?: string;
  path?: string;
  operation?: string;
  reason?: string;
} {
  if (!isRecord(ask)) return false;
  return (
    ask.kind === "external_directory" &&
    typeof ask.grant_id === "string" &&
    ask.grant_id.startsWith("outside:")
  );
}

function summarizeAsks(asks: unknown): string {
  if (!Array.isArray(asks) || asks.length === 0) return "";
  return asks
    .map((a) => {
      if (!isRecord(a)) return String(a);
      const op = typeof a.operation === "string" ? a.operation : "access";
      const target = typeof a.path === "string" ? a.path : (typeof a.grant_id === "string" ? a.grant_id : "unknown");
      const reason = typeof a.reason === "string" ? ` (${a.reason})` : "";
      return `${op}: ${target}${reason}`;
    })
    .join(", ");
}

function fallbackFormatForegroundResult(data: Record<string, unknown>): string {
  const output = typeof data.output_preview === "string" ? data.output_preview : "";
  const outputPath = typeof data.output_path === "string" ? data.output_path : "";
  const truncated = data.output_truncated === true;
  const status = data.status;
  const exit = data.exit_code;
  let rendered = output;
  if (truncated && outputPath) {
    rendered += `\n[output truncated; full output at ${outputPath}]`;
  }
  if (status === "timed_out") {
    rendered += "\n[command timed out]";
    if (typeof data.status_reason === "string" && data.status_reason !== "") {
      rendered += ` ${data.status_reason}`;
    }
  }
  if (typeof exit === "number" && (exit !== 0 || typeof data.remote_result_warning === "string")) {
    rendered += `\n[exit code: ${exit}]`;
  }
  if (typeof data.remote_result_warning === "string") {
    rendered += `\n${data.remote_result_warning}`;
  }
  return rendered;
}

export class AftSessionClient {
  readonly sessionId: string;
  readonly editMode: EditMode;
  readonly outsideProject: OutsideProjectPolicy;
  readonly revisionReads: boolean;
  readonly githubRead: boolean;
  private readonly githubReadExplicit: boolean;
  private readonly verbose: boolean;
  private readonly disableIndexes: boolean;
  private readonly disabledTools?: string[];
  private readonly subcConnectionFile?: string;
  private readonly leases = new Map<string, string>();
  private pool: AftTransportPoolLike | null = null;
  private bridgeMod: AftBridgeModule | null = null;
  private initPromise: Promise<AftTransportPoolLike> | null = null;
  private closed = false;
  private leaseCounter = 0;

  constructor(options?: Partial<UserAftSettings> & { sessionId?: string; verbose?: boolean }) {
    this.sessionId =
      (options?.sessionId ?? process.env.AFT_AGY_SESSION_ID ?? "").trim() ||
      `aft-agy-${process.pid}-${Date.now()}`;
    const loaded = loadUserSettings();
    this.editMode = options?.editMode ?? loaded.editMode;
    this.outsideProject = options?.outsideProject ?? loaded.outsideProject;
    this.subcConnectionFile = options?.subcConnectionFile ?? loaded.subcConnectionFile;
    this.disabledTools = options?.disabledTools ?? loaded.disabledTools;
    this.disableIndexes = options?.disableIndexes ?? loaded.disableIndexes;
    this.revisionReads = options?.revisionReads ?? loaded.revisionReads;
    this.githubReadExplicit = options?.githubRead !== undefined ? true : Boolean(loaded.githubReadExplicit);
    this.githubRead = options?.githubRead ?? loaded.githubRead;
    this.verbose = options?.verbose ?? isTruthyEnv(process.env.AFT_AGY_VERBOSE);
  }

  private getLease(projectRoot: string): string {
    const key = path.resolve(projectRoot);
    let lease = this.leases.get(key);
    if (!lease) {
      this.leaseCounter += 1;
      lease = `aft-agy-${process.pid}-${this.leaseCounter}`;
      this.leases.set(key, lease);
    }
    return lease;
  }

  getCommandTimeoutMs(command: string): number {
    const fromBridge = this.bridgeMod?.timeoutForCommand?.(command);
    if (typeof fromBridge === "number" && Number.isFinite(fromBridge) && fromBridge > 0) {
      return fromBridge;
    }
    return FALLBACK_COMMAND_TIMEOUTS[command] ?? DEFAULT_FALLBACK_TIMEOUT_MS;
  }

  formatBashResult(data: Record<string, unknown>): string {
    if (typeof this.bridgeMod?.formatForegroundResult === "function") {
      return this.bridgeMod.formatForegroundResult(data);
    }
    return fallbackFormatForegroundResult(data);
  }

  isTerminalBashStatus(status: unknown): boolean {
    if (typeof this.bridgeMod?.isTerminalStatus === "function") {
      return this.bridgeMod.isTerminalStatus(status);
    }
    return typeof status === "string" && FALLBACK_TERMINAL_STATUSES.has(status);
  }

  assertPathAllowed(targetPath: string, projectRoot: string, access: PathAccessKind = "write"): void {
    if (isGithubResourcePath(targetPath)) {
      throw new Error(`Permission denied: GitHub resource '${targetPath}' cannot be accessed as a local filesystem path.`);
    }
    if (this.outsideProject === "allow") return;
    if (this.outsideProject === "ask_to_change" && access === "read") return;
    const decode = this.bridgeMod?.decodeFileUrl ?? fallbackDecodeFileUrl;
    const decoded = decode(targetPath);
    const resolved = path.resolve(projectRoot, expandHome(decoded));
    if (isWithinRoot(resolved, projectRoot)) return;
    if (this.outsideProject === "refuse") {
      throw new Error(
        `Permission denied: '${targetPath}' is outside project root '${projectRoot}' (file_access.outside_project=refuse).`,
      );
    }
    if (this.outsideProject === "ask_to_change") {
      throw new Error(
        `Permission denied: write access to '${targetPath}' is outside project root '${projectRoot}'. Non-interactive aft-agy MCP cannot prompt for 'ask_to_change'; set AFT_AGY_OUTSIDE_PROJECT=allow in providers.json env if intended.`,
      );
    }
    throw new Error(
      `Permission denied: '${targetPath}' is outside project root '${projectRoot}'. Non-interactive aft-agy MCP cannot prompt for 'ask'; set AFT_AGY_OUTSIDE_PROJECT=allow in providers.json env or file_access.outside_project='allow' in aft.jsonc if intended.`,
    );
  }

  private createLogger(): LoggerLike {
    const write = (level: string, message: string, meta?: unknown) => {
      if (!this.verbose && level !== "warn" && level !== "error") return;
      process.stderr.write(`[aft-agy:${level}] ${message}${formatMeta(meta)}\n`);
    };
    return {
      log: (message: string, meta?: unknown) => write("info", message, meta),
      debug: (message: string, meta?: unknown) => write("debug", message, meta),
      info: (message: string, meta?: unknown) => write("info", message, meta),
      warn: (message: string, meta?: unknown) => write("warn", message, meta),
      error: (message: string, meta?: unknown) => write("error", message, meta),
    };
  }

  async ensurePool(): Promise<AftTransportPoolLike> {
    if (this.closed) {
      throw new Error("AftSessionClient is closed");
    }
    if (this.pool) return this.pool;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const bridgePath = resolveBridgePath();
      const mod = (await import(pathToFileURL(bridgePath).href)) as AftBridgeModule;
      if (typeof mod.createAftTransportPool !== "function") {
        throw new Error(`Invalid @cortexkit/aft-bridge module at ${bridgePath}: missing createAftTransportPool`);
      }

      const logger = this.createLogger();
      mod.setActiveLogger?.(logger);
      this.bridgeMod = mod;

      // Fail loud when subc.connection_file is configured but missing: never silently split-brain to standalone.
      const useSubc = Boolean(this.subcConnectionFile);
      let binaryPath: string | null = null;
      if (!useSubc) {
        binaryPath = resolveDefaultBinaryPath();
        if (!binaryPath && typeof mod.findBinary === "function") {
          binaryPath = await mod.findBinary();
        }
        if (!binaryPath) {
          throw new Error("Could not locate 'aft' native binary. Set AFT_AGY_BIN to the executable path.");
        }
      }

      const buildTiers = (projectRoot: string) =>
        buildConfigTiersForRoot({
          mod,
          projectRoot,
          editMode: this.editMode,
          outsideProject: this.outsideProject,
          disabledTools: this.disabledTools,
          disableIndexes: this.disableIndexes,
          ...(this.githubReadExplicit ? { githubRead: this.githubRead } : {}),
        });

      const initial = buildTiers(process.cwd());
      const configOverrides = buildPoolConfigOverrides({
        harness: HARNESS_ID,
        storageDir: typeof mod.resolveCortexKitStorageRoot === "function"
          ? mod.resolveCortexKitStorageRoot()
          : undefined,
        userConfigPath: initial.userConfigPath,
        tiers: initial.tiers,
        githubReadExplicit: this.githubReadExplicit,
      });

      const pool = await mod.createAftTransportPool({
        harness: HARNESS_ID,
        binaryPath,
        ...(useSubc ? { subcConnectionFile: this.subcConnectionFile } : {}),
        poolOptions: {
          ...(binaryPath ? { binaryPath } : {}),
          logger,
          projectConfigLoader: (projectRoot: string) => ({
            config: buildTiers(projectRoot).tiers,
          }),
        },
        configOverrides,
      });

      if (this.closed) {
        await pool.shutdown().catch(() => {});
        throw new Error("AftSessionClient closed during initialization");
      }

      this.pool = pool;
      return pool;
    })();

    try {
      return await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  private async runWithOutsidePermissions<T extends Record<string, unknown>>(
    rawArgs: Record<string, unknown>,
    execFn: (attemptArgs: Record<string, unknown>) => Promise<T>,
  ): Promise<T> {
    const { permissions_granted: _untrusted, ...clean } = rawArgs;
    let granted: string[] = [];
    const approvedThisCall = new Set<string>();
    const expiredReasks = new Map<string, number>();
    const replacedRouteReasks = new Set<string>();

    for (let round = 0; ; round++) {
      if (round >= MAX_OUTSIDE_PERMISSION_ROUNDS) {
        throw new Error(`outside-access permission retry stopped after ${MAX_OUTSIDE_PERMISSION_ROUNDS} rounds`);
      }

      const attemptArgs = granted.length > 0 ? { ...clean, permissions_granted: [...granted] } : clean;
      let response: Record<string, unknown>;
      try {
        response = await execFn(attemptArgs);
      } catch (err) {
        const errRec = isRecord(err) ? err : {};
        if (errRec.code !== "permission_required") throw err;
        response = isRecord(errRec.response)
          ? errRec.response
          : {
              success: false,
              code: "permission_required",
              message: err instanceof Error ? err.message : String(err),
              asks: errRec.asks,
            };
      }

      const nextGranted = Array.isArray(response.permissions_continuation)
        ? response.permissions_continuation.filter((id): id is string => typeof id === "string" && id.startsWith("outside:"))
        : [];
      delete response.permissions_continuation;

      if (response.success !== false || response.code !== "permission_required") {
        return response as T;
      }

      const asks = response.asks;
      if (!Array.isArray(asks) || asks.length === 0 || !asks.every(isOutsideAccessAsk)) {
        const detail = summarizeAsks(asks);
        const msg = typeof response.message === "string" && response.message.length > 0
          ? response.message
          : "Permission required by AFT";
        return {
          ...response,
          success: false,
          code: typeof response.code === "string" ? response.code : "permission_required",
          message: detail ? `${msg} (${detail}). Non-interactive aft-agy MCP cannot prompt.` : `${msg}. Non-interactive aft-agy MCP cannot prompt.`,
        } as unknown as T;
      }

      const autoApprove =
        this.outsideProject === "allow" ||
        (this.outsideProject === "ask_to_change" && asks.every((a) => a.operation === "read"));
      if (!autoApprove) {
        const detail = summarizeAsks(asks);
        return {
          success: false,
          code: "permission_denied",
          message: `Permission denied by non-interactive aft-agy MCP for outside-project access (${detail}). Set AFT_AGY_OUTSIDE_PROJECT=allow in providers.json env if intended.`,
          asks,
        } as unknown as T;
      }

      granted = [...nextGranted];
      const askKey = (ask: { path?: string; operation?: string; grant_id?: string }) =>
        ask.path === undefined
          ? JSON.stringify(["grant", ask.grant_id])
          : JSON.stringify([ask.operation ?? "", ask.path]);

      for (const ask of asks) {
        const key = askKey(ask);
        if (approvedThisCall.has(key)) {
          const where = ask.path ?? "an outside path";
          if (ask.reason === "approval_route_replaced" && !replacedRouteReasks.has(key)) {
            replacedRouteReasks.add(key);
          } else if (ask.reason === "approval_expired") {
            const count = expiredReasks.get(key) ?? 0;
            if (count >= MAX_EXPIRED_REASKS_PER_PATH) {
              throw new Error(`outside access to ${where} kept expiring before it was approved`);
            }
            expiredReasks.set(key, count + 1);
          } else {
            throw new Error(`outside access to ${where} was refused again after it was approved`);
          }
        }
        approvedThisCall.add(key);
        if (ask.grant_id && !granted.includes(ask.grant_id)) {
          granted.push(ask.grant_id);
        }
      }
    }
  }

  async callTool(
    projectRoot: string,
    aftCommand: string,
    rawArgs: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<AftToolCallResult> {
    const pool = await this.ensurePool();
    const root = path.resolve(projectRoot);
    const editRegistration = {
      lease: this.getLease(root),
      format: this.editMode === "hashline" ? "hashline" : "standard",
    };
    const timeoutMs = this.getCommandTimeoutMs(aftCommand);
    return this.runWithOutsidePermissions(rawArgs, (attemptArgs) =>
      pool.toolCall(
        root,
        { sessionID: this.sessionId },
        aftCommand,
        attemptArgs,
        {
          editRegistration,
          timeoutMs,
          transportTimeoutMs: timeoutMs,
          ...options,
        },
      ),
    );
  }

  async sendCommand(
    projectRoot: string,
    command: string,
    params: Record<string, unknown> = {},
    options?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const pool = await this.ensurePool();
    const bridge = pool.getBridge(path.resolve(projectRoot));
    const timeoutMs = this.getCommandTimeoutMs(command);
    return this.runWithOutsidePermissions(params, (attemptParams) =>
      bridge.send(
        command,
        {
          ...attemptParams,
          session_id: this.sessionId,
        },
        {
          timeoutMs,
          transportTimeoutMs: timeoutMs,
          ...options,
        },
      ),
    );
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.initPromise) {
      await this.initPromise.catch(() => {});
    }
    const p = this.pool;
    this.pool = null;
    if (p) {
      await p.shutdown();
    }
  }
}

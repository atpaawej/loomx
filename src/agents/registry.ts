import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentConfig } from "../types";
import { BUILT_IN_AGENTS } from "./presets";

export type WhichFn = (bin: string) => string | null | undefined;

export interface ResolvedAgent extends AgentConfig {
  available: boolean;
  resolvedBinary?: string;
}

export interface AgentRegistryOptions {
  presets?: AgentConfig[];
  configPath?: string;
  whichFn?: WhichFn;
}

interface CustomAgentsFile {
  agents?: unknown[];
}

function defaultConfigPath(): string {
  return join(homedir(), ".config", "loom", "agents.json");
}

function defaultWhich(bin: string): string | null {
  return Bun.which(bin);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCustomAgent(entry: unknown): AgentConfig | null {
  if (!isRecord(entry)) {
    return null;
  }
  if (typeof entry.id !== "string" || entry.id.trim() === "") {
    return null;
  }
  if (typeof entry.name !== "string" || entry.name.trim() === "") {
    return null;
  }

  const models = Array.isArray(entry.models)
    ? entry.models.filter((m): m is string => typeof m === "string")
    : [];

  const command = Array.isArray(entry.command)
    ? entry.command.filter((part): part is string => typeof part === "string")
    : undefined;

  return {
    id: entry.id,
    name: entry.name,
    command,
    requiresBinary: typeof entry.requiresBinary === "string" ? entry.requiresBinary : undefined,
    acpBinary: typeof entry.acpBinary === "string" ? entry.acpBinary : undefined,
    acpPackage: typeof entry.acpPackage === "string" ? entry.acpPackage : undefined,
    models,
    defaultModel: typeof entry.defaultModel === "string" ? entry.defaultModel : undefined,
    installHint: typeof entry.installHint === "string" ? entry.installHint : undefined,
    description: typeof entry.description === "string" ? entry.description : undefined,
  };
}

function mergeAgentConfigs(base: AgentConfig[], custom: AgentConfig[]): AgentConfig[] {
  const merged = new Map<string, AgentConfig>();

  for (const agent of base) {
    merged.set(agent.id, { ...agent, models: [...agent.models] });
  }

  for (const entry of custom) {
    const existing = merged.get(entry.id);
    if (!existing) {
      merged.set(entry.id, entry);
      continue;
    }

    // If a custom config defines its own command without adapter overrides,
    // replace the inherited adapter/command fields instead of falling back to them.
    const overridesCommand = entry.command !== undefined && entry.command.length > 0;
    merged.set(entry.id, {
      ...existing,
      ...entry,
      requiresBinary: overridesCommand
        ? entry.requiresBinary
        : (entry.requiresBinary ?? existing.requiresBinary),
      acpBinary: overridesCommand ? entry.acpBinary : (entry.acpBinary ?? existing.acpBinary),
      acpPackage: overridesCommand ? entry.acpPackage : (entry.acpPackage ?? existing.acpPackage),
      models: entry.models.length > 0 ? entry.models : existing.models,
      defaultModel: entry.defaultModel ?? existing.defaultModel,
      installHint: entry.installHint ?? existing.installHint,
      description: entry.description ?? existing.description,
    });
  }

  return Array.from(merged.values());
}

/**
 * Discovers built-in and user-configured ACP agents and resolves runnable commands.
 */
export class AgentRegistry {
  private readonly presets: AgentConfig[];
  private readonly configPath: string;
  private readonly whichFn: WhichFn;
  private agents: ResolvedAgent[] = [];
  private byId = new Map<string, ResolvedAgent>();

  constructor(options: AgentRegistryOptions = {}) {
    this.presets = options.presets ?? BUILT_IN_AGENTS;
    this.configPath = options.configPath ?? defaultConfigPath();
    this.whichFn = options.whichFn ?? defaultWhich;
  }

  /**
   * Loads presets and custom agent configs, probing PATH for runnable commands.
   */
  async load(): Promise<ResolvedAgent[]> {
    const customAgents = await this.readCustomAgents();
    const configs = mergeAgentConfigs(this.presets, customAgents);

    this.agents = configs.map((config) => this.resolveAgent(config));
    this.byId = new Map(this.agents.map((agent) => [agent.id, agent]));
    return this.list();
  }

  /**
   * Returns all discovered agents in configured order.
   */
  list(): ResolvedAgent[] {
    return [...this.agents];
  }

  /**
   * Returns a single resolved agent by id, if registered.
   */
  get(id: string): ResolvedAgent | undefined {
    return this.byId.get(id);
  }

  /**
   * Returns the resolved argv command for an available agent, or null otherwise.
   */
  resolveCommand(id: string): string[] | null {
    const agent = this.byId.get(id);
    if (!agent || !agent.available || !agent.command || agent.command.length === 0) {
      return null;
    }
    return [...agent.command];
  }

  private async readCustomAgents(): Promise<AgentConfig[]> {
    const file = Bun.file(this.configPath);
    if (!(await file.exists())) {
      return [];
    }

    let parsed: CustomAgentsFile;
    try {
      parsed = (await file.json()) as CustomAgentsFile;
    } catch {
      return [];
    }

    if (!isRecord(parsed) || !Array.isArray(parsed.agents)) {
      return [];
    }

    const custom: AgentConfig[] = [];
    for (const item of parsed.agents) {
      const parsedAgent = parseCustomAgent(item);
      if (parsedAgent) {
        custom.push(parsedAgent);
      }
    }
    return custom;
  }

  private resolveAgent(config: AgentConfig): ResolvedAgent {
    const unavailable = (hint?: string): ResolvedAgent => ({
      ...config,
      command: undefined,
      available: false,
      installHint: config.installHint ?? hint,
    });

    const requiredBin = config.requiresBinary;
    if (requiredBin) {
      const requiredPath = this.whichFn(requiredBin);
      if (!requiredPath) {
        return unavailable(`Install '${requiredBin}' and ensure it is on PATH.`);
      }
    }

    if (config.command && config.command.length > 0) {
      const targetBin = config.command[0];
      const binPath = this.whichFn(targetBin);
      if (binPath) {
        return {
          ...config,
          command: [...config.command],
          available: true,
          resolvedBinary: binPath,
        };
      }
      return unavailable(`Install '${targetBin}' and ensure it is on PATH.`);
    }

    if (config.acpBinary) {
      const acpBinPath = this.whichFn(config.acpBinary);
      if (acpBinPath) {
        return {
          ...config,
          command: [config.acpBinary],
          available: true,
          resolvedBinary: acpBinPath,
        };
      }
    }

    if (config.acpPackage) {
      const bunxPath = this.whichFn("bunx");
      if (bunxPath) {
        return {
          ...config,
          command: ["bunx", config.acpPackage],
          available: true,
          resolvedBinary: bunxPath,
        };
      }
    }

    return unavailable(
      config.acpPackage
        ? `Install '${config.acpPackage}' or ensure 'bunx' is on PATH.`
        : undefined,
    );
  }
}

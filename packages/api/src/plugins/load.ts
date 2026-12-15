import fs from 'fs';
import path from 'path';
import type { PluginDiagnostic, PluginLoadResult, PluginManifest } from './types';
import type { PluginHookCapabilities } from '~/agents/hooks';
import type { PluginHooksResult } from './hooks';
import { realpathAllowingMissing, resolveWithinRoot } from './paths';
import {
  CLAUDE_PLUGIN_MANIFEST_FILE,
  PLUGIN_MANIFEST_FILE,
  PLUGIN_MANIFEST_SCHEMA_ID,
  PLUGIN_MCP_FILE,
} from './constants';
import { loadPluginHooks, reportUnexecutedHooks } from './hooks';
import { readMcpConfig, schemaVersion } from './mcp';
import { validateManifest } from './manifest';
import { loadPluginSkills } from './skills';

export interface LoadPluginOptions {
  /** Root under which each plugin's persistent `PLUGIN_DATA` directory is created. */
  dataRoot: string;
  hookCapabilities?: PluginHookCapabilities;
}

function rejected(root: string, diagnostics: PluginDiagnostic[]): PluginLoadResult {
  return { status: 'rejected', root, diagnostics };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readMcpDocument(
  realRoot: string,
): Promise<{ document?: unknown; diagnostics: PluginDiagnostic[] }> {
  const mcpPath = await resolveWithinRoot(realRoot, PLUGIN_MCP_FILE);
  if (mcpPath === null) {
    return {
      diagnostics: [
        {
          code: 'path_escape',
          severity: 'warning',
          message: 'mcp.json resolves outside the plugin root; MCP was disabled for this plugin',
          location: PLUGIN_MCP_FILE,
        },
      ],
    };
  }

  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(mcpPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { diagnostics: [] };
    }
    return {
      diagnostics: [
        {
          code: 'mcp_unreadable',
          severity: 'warning',
          message: `mcp.json could not be read: ${errorMessage(error)}`,
          location: PLUGIN_MCP_FILE,
        },
      ],
    };
  }
  if (!stat.isFile()) {
    return {
      diagnostics: [
        {
          code: 'component_location_invalid',
          severity: 'warning',
          message: 'mcp.json is not a regular file; MCP was disabled for this plugin',
          location: PLUGIN_MCP_FILE,
        },
      ],
    };
  }

  try {
    return { document: JSON.parse(await fs.promises.readFile(mcpPath, 'utf8')), diagnostics: [] };
  } catch (error) {
    return {
      diagnostics: [
        {
          code: 'mcp_invalid_json',
          severity: 'warning',
          message: `mcp.json is not valid JSON: ${errorMessage(error)}`,
          location: PLUGIN_MCP_FILE,
        },
      ],
    };
  }
}

type ManifestDocument = { document?: unknown; diagnostics: PluginDiagnostic[]; missing?: true };

async function readManifestDocument(
  realRoot: string,
  file: string,
): Promise<ManifestDocument> {
  const manifestPath = await resolveWithinRoot(realRoot, file);
  if (manifestPath === null) {
    return {
      diagnostics: [
        {
          code: 'path_escape',
          severity: 'error',
          message: `${file} resolves outside the plugin root`,
          location: file,
        },
      ],
    };
  }

  let raw: string;
  try {
    raw = await fs.promises.readFile(manifestPath, 'utf8');
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
    return {
      ...(missing && { missing: true as const }),
      diagnostics: [
        {
          code: missing ? 'manifest_missing' : 'manifest_unreadable',
          severity: 'error',
          message: missing
            ? `${PLUGIN_MANIFEST_FILE} was not found in the plugin root`
            : `${file} could not be read: ${errorMessage(error)}`,
          location: file,
        },
      ],
    };
  }

  try {
    return { document: JSON.parse(raw), diagnostics: [] };
  } catch (error) {
    return {
      diagnostics: [
        {
          code: 'manifest_invalid_json',
          severity: 'error',
          message: `${file} is not valid JSON: ${errorMessage(error)}`,
          location: file,
        },
      ],
    };
  }
}

const SHARED_MANIFEST_KEYS = [
  'name',
  'version',
  'description',
  'homepage',
  'repository',
  'license',
  'keywords',
] as const;

/**
 * An Agent Plugins manifest from a Claude Code one: the metadata fields both formats share,
 * with this client's schema. Fields only Claude Code reads (commands, agents, hooks and MCP
 * paths) are left out; the plugin's `skills/` and `mcp.json` load as for any plugin.
 */
function fromClaudeManifest(document: unknown): unknown {
  if (typeof document !== 'object' || document === null || Array.isArray(document)) {
    return document;
  }
  const source = document as Record<string, unknown>;
  const manifest: Record<string, unknown> = { $schema: PLUGIN_MANIFEST_SCHEMA_ID };
  for (const key of SHARED_MANIFEST_KEYS) {
    if (source[key] !== undefined) {
      manifest[key] = source[key];
    }
  }
  if (typeof source.repository === 'object' && source.repository !== null) {
    const url = (source.repository as Record<string, unknown>).url;
    if (typeof url === 'string') {
      manifest.repository = url;
    }
  }
  const author = source.author;
  if (typeof author === 'string') {
    manifest.author = { name: author };
  } else if (typeof author === 'object' && author !== null && !Array.isArray(author)) {
    const { name, email, url } = author as Record<string, unknown>;
    manifest.author = Object.fromEntries(
      Object.entries({ name, email, url }).filter(([, value]) => value !== undefined),
    );
  }
  return manifest;
}

async function readManifest(
  realRoot: string,
): Promise<{ manifest?: PluginManifest; diagnostics: PluginDiagnostic[] }> {
  let read = await readManifestDocument(realRoot, PLUGIN_MANIFEST_FILE);
  let document = read.document;
  if (read.missing) {
    const claude = await readManifestDocument(realRoot, CLAUDE_PLUGIN_MANIFEST_FILE);
    if (!claude.missing) {
      read = claude;
      document = fromClaudeManifest(claude.document);
    }
  }
  if (read.document === undefined) {
    return { diagnostics: read.diagnostics };
  }

  const result = validateManifest(document);
  if (result.status === 'rejected') {
    return { diagnostics: result.diagnostics };
  }
  return { manifest: result.manifest, diagnostics: result.diagnostics };
}

/**
 * Loads one Agent Plugins package. A manifest failure rejects the plugin;
 * every component failure below it is isolated so independently valid
 * components still load (§11.3).
 */
export async function loadPlugin(
  root: string,
  options: LoadPluginOptions,
): Promise<PluginLoadResult> {
  const realRoot = await realpathAllowingMissing(root);
  const { manifest, diagnostics: manifestDiagnostics } = await readManifest(realRoot);
  if (manifest === undefined) {
    return rejected(realRoot, manifestDiagnostics);
  }

  const diagnostics: PluginDiagnostic[] = [...manifestDiagnostics];
  const dataDirectory = path.join(options.dataRoot, manifest.name);
  try {
    await fs.promises.mkdir(dataDirectory, { recursive: true });
  } catch (error) {
    return rejected(realRoot, [
      ...diagnostics,
      {
        code: 'data_directory_unavailable',
        severity: 'error',
        message: `The persistent data directory could not be created: ${errorMessage(error)}`,
        location: dataDirectory,
      },
    ]);
  }
  const realDataDirectory = await realpathAllowingMissing(dataDirectory);

  const [skillsResult, mcpDocument, hooksResult] = await Promise.all([
    loadPluginSkills(realRoot, manifest.name),
    readMcpDocument(realRoot),
    options.hookCapabilities === undefined
      ? reportUnexecutedHooks(realRoot).then<PluginHooksResult>((diagnostics) => ({ diagnostics }))
      : loadPluginHooks(realRoot, options.hookCapabilities),
  ]);

  diagnostics.push(
    ...skillsResult.diagnostics,
    ...mcpDocument.diagnostics,
    ...hooksResult.diagnostics,
  );

  const mcpResult =
    mcpDocument.document === undefined
      ? { servers: [], diagnostics: [] }
      : await readMcpConfig(mcpDocument.document, {
          realRoot,
          dataDirectory: realDataDirectory,
          declaredVersion: schemaVersion(manifest.$schema) ?? '',
        });
  diagnostics.push(...mcpResult.diagnostics);

  return {
    status: 'loaded',
    plugin: {
      root: realRoot,
      dataDirectory: realDataDirectory,
      manifest,
      skills: skillsResult.skills,
      mcpServers: mcpResult.servers,
      ...(hooksResult.hooks !== undefined && { hooks: hooksResult.hooks }),
      diagnostics,
    },
  };
}

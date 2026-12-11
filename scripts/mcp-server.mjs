#!/usr/bin/env node
/**
 * zcode-think-translate — MCP server
 *
 * Implements the MCP stdio protocol (JSON-RPC 2.0 with Content-Length framing).
 * Provides tools to get/set translation config and translate text on demand.
 *
 * Config file: ~/.zcode/cli/zcode-think-translate.json
 */

import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

// ── Config ────────────────────────────────────────────────────────────────────

const CONFIG_PATH = join(homedir(), '.zcode', 'cli', 'zcode-think-translate.json');
const CACHE_DIR   = join(homedir(), '.zcode', 'cli', 'zcode-think-translate', 'cache');

const DEFAULT_CONFIG = {
  enabled: true,
  targetLang: 'zh-CN',
  translateThinking: true,
  translateBody: true,
  translateAllTurns: false,
  providers: ['google', 'bing'],
  maxCharsPerBlock: 3000,
  llm: {
    enabled: false,
    baseURL: '',
    apiKey: '',
    model: 'deepseek-chat'
  }
};

function loadConfig() {
  try {
    if (existsSync(CONFIG_PATH)) {
      const saved = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
      return { ...DEFAULT_CONFIG, ...saved, llm: { ...DEFAULT_CONFIG.llm, ...(saved.llm || {}) } };
    }
  } catch { /* ignore */ }
  return { ...DEFAULT_CONFIG };
}

function saveConfig(cfg) {
  writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
}

/** Strip resolved API key from config before exposing it to the model. */
function safeConfig(cfg) {
  return { ...cfg, llm: { ...cfg.llm, apiKey: cfg.llm.apiKey ? '(configured)' : '' } };
}

// ── Cache helpers ─────────────────────────────────────────────────────────────

/** Read all cache entries, sorted newest-first. */
function readCacheEntries() {
  if (!existsSync(CACHE_DIR)) return [];
  try {
    return readdirSync(CACHE_DIR)
      .filter(f => f.endsWith('.json'))
      .map(f => {
        try { return JSON.parse(readFileSync(join(CACHE_DIR, f), 'utf8')); }
        catch { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => b.timestamp - a.timestamp);
  } catch { return []; }
}

// ── Tool definitions ──────────────────────────────────────────────────────────

const TOOLS = [
  {
    name: 'translate_config_get',
    description: 'Get the current zcode-think-translate configuration.',
    inputSchema: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'translate_config_set',
    description:
      'Update one or more translation settings. ' +
      'Pass only the fields you want to change. ' +
      'providers array order determines the fallback chain (google, bing, llm).',
    inputSchema: {
      type: 'object',
      properties: {
        enabled:            { type: 'boolean', description: 'Enable or disable all translation' },
        targetLang:         { type: 'string',  description: 'BCP-47 target language, e.g. zh-CN, ja, ko, en' },
        translateThinking:  { type: 'boolean', description: 'Translate COT / thinking blocks' },
        translateBody:      { type: 'boolean', description: 'Translate response body text' },
        translateAllTurns:  { type: 'boolean', description: 'Translate every assistant turn, not just the last' },
        providers:          { type: 'array', items: { type: 'string' }, description: 'Provider chain: google | bing | llm' },
        maxCharsPerBlock:   { type: 'number',  description: 'Max characters to translate per block (0 = unlimited)' },
        llm_enabled:        { type: 'boolean', description: 'Enable the LLM provider' },
        llm_baseURL:        { type: 'string',  description: 'OpenAI-compatible base URL, e.g. http://127.0.0.1:8787/v1' },
        llm_apiKey:         { type: 'string',  description: 'API key for the LLM endpoint' },
        llm_model:          { type: 'string',  description: 'Model name, e.g. deepseek-chat, gpt-4o-mini' }
      },
      required: []
    }
  },
  {
    name: 'translate_toggle',
    description: 'Toggle translation on or off. Returns the new state.',
    inputSchema: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'translate_get_latest',
    description: 'Get the most recent translation entry from the cache. Used by the side panel to poll for new translations.',
    inputSchema: {
      type: 'object',
      properties: {
        after: { type: 'number', description: 'Only return an entry with timestamp strictly newer than this value (ms). Pass 0 or omit for the absolute latest.' }
      },
      required: []
    }
  },
  {
    name: 'translate_list_session',
    description: 'List recent translation entries, optionally filtered by session ID.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Filter by session ID. Omit to list across all sessions.' },
        limit:     { type: 'number', description: 'Maximum entries to return (default 10).' }
      },
      required: []
    }
  }
];

// ── Tool handlers ─────────────────────────────────────────────────────────────

function handleToolCall(name, args) {
  const cfg = loadConfig();

  if (name === 'translate_config_get') {
    return { content: [{ type: 'text', text: JSON.stringify(safeConfig(cfg), null, 2) }] };
  }

  if (name === 'translate_toggle') {
    cfg.enabled = !cfg.enabled;
    saveConfig(cfg);
    const state = cfg.enabled ? '✅ 已开启' : '⏸️ 已暂停';
    return { content: [{ type: 'text', text: `翻译${state}` }] };
  }

  if (name === 'translate_get_latest') {
    const after = Number(args?.after ?? 0);
    const entries = readCacheEntries();
    const entry = entries.find(e => e.timestamp > after) ?? null;
    return { content: [{ type: 'text', text: JSON.stringify({ found: !!entry, entry }) }] };
  }

  if (name === 'translate_list_session') {
    const { sessionId, limit = 10 } = args || {};
    const entries = readCacheEntries();
    const filtered = sessionId ? entries.filter(e => e.sessionId === sessionId) : entries;
    return { content: [{ type: 'text', text: JSON.stringify(filtered.slice(0, Math.max(1, limit))) }] };
  }

  if (name === 'translate_config_set') {
    const a = args || {};
    if (a.enabled            !== undefined) cfg.enabled            = a.enabled;
    if (a.targetLang         !== undefined) cfg.targetLang         = a.targetLang;
    if (a.translateThinking  !== undefined) cfg.translateThinking  = a.translateThinking;
    if (a.translateBody      !== undefined) cfg.translateBody      = a.translateBody;
    if (a.translateAllTurns  !== undefined) cfg.translateAllTurns  = a.translateAllTurns;
    if (a.providers          !== undefined) cfg.providers          = a.providers;
    if (a.maxCharsPerBlock   !== undefined) cfg.maxCharsPerBlock   = a.maxCharsPerBlock;
    if (a.llm_enabled        !== undefined) cfg.llm.enabled        = a.llm_enabled;
    if (a.llm_baseURL        !== undefined) cfg.llm.baseURL        = a.llm_baseURL;
    if (a.llm_apiKey         !== undefined) cfg.llm.apiKey         = a.llm_apiKey;
    if (a.llm_model          !== undefined) cfg.llm.model          = a.llm_model;
    saveConfig(cfg);
    return {
      content: [{
        type: 'text',
        text: `配置已更新:\n${JSON.stringify(safeConfig(cfg), null, 2)}`
      }]
    };
  }

  throw new Error(`Unknown tool: ${name}`);
}

// ── MCP stdio transport (Content-Length framing, JSON-RPC 2.0) ───────────────

function writeMsg(obj) {
  const json = JSON.stringify(obj);
  const header = `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n`;
  process.stdout.write(header + json);
}

function respond(id, result) { writeMsg({ jsonrpc: '2.0', id, result }); }
function respondErr(id, code, message) { writeMsg({ jsonrpc: '2.0', id, error: { code, message } }); }

function handleMsg(req) {
  const { id, method, params = {} } = req;
  try {
    if (method === 'initialize') {
      respond(id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'zcode-think-translate', version: '0.2.0' }
      });
    } else if (method === 'notifications/initialized') {
      // no response needed for notifications
    } else if (method === 'resources/list') {
      respond(id, { resources: [] });
    } else if (method === 'resources/read') {
      respondErr(id, -32602, 'No server-side resources registered');
    } else if (method === 'tools/list') {
      respond(id, { tools: TOOLS });
    } else if (method === 'tools/call') {
      const result = handleToolCall(params.name, params.arguments);
      respond(id, result);
    } else if (method === 'ping') {
      respond(id, {});
    } else if (id !== undefined) {
      respondErr(id, -32601, `Method not found: ${method}`);
    }
  } catch (e) {
    if (id !== undefined) respondErr(id, -32603, e.message);
  }
}

// ── stdio server entry point (called by __zcode-plugin-host or directly) ──────

export async function main() {
  let buf = Buffer.alloc(0);
  process.stdin.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (true) {
      const str = buf.toString('utf8');
      const sep = str.indexOf('\r\n\r\n');
      if (sep === -1) break;
      const header = str.slice(0, sep);
      const clMatch = header.match(/Content-Length:\s*(\d+)/i);
      if (!clMatch) { buf = buf.slice(sep + 4); continue; }
      const bodyLen = parseInt(clMatch[1], 10);
      const bodyStart = Buffer.byteLength(str.slice(0, sep + 4), 'utf8');
      if (buf.length < bodyStart + bodyLen) break;
      const body = buf.slice(bodyStart, bodyStart + bodyLen).toString('utf8');
      buf = buf.slice(bodyStart + bodyLen);
      try { handleMsg(JSON.parse(body)); } catch { /* ignore malformed */ }
    }
  });

  process.stdin.on('end', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
  process.on('SIGINT',  () => process.exit(0));
}

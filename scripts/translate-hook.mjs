#!/usr/bin/env node
/**
 * zcode-think-translate — Stop hook
 *
 * Reads the conversation transcript from stdin (ZCode hook JSON),
 * extracts thinking blocks (COT) and text blocks from the latest
 * assistant turn(s), translates them via a provider chain, and
 * returns { additionalContext } to show the translation inline.
 *
 * Config file: ~/.zcode/cli/zcode-think-translate.json
 */

import { execFileSync } from 'child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { homedir } from 'os';

// ── Config ────────────────────────────────────────────────────────────────────

const CONFIG_PATH = join(homedir(), '.zcode', 'cli', 'zcode-think-translate.json');

const DEFAULT_CONFIG = {
  enabled: true,
  targetLang: 'zh-CN',
  translateThinking: true,
  translateBody: true,
  translateAllTurns: false,   // translate all assistant turns, not just the last
  providers: ['google', 'bing'], // tried in order; add 'llm' to use LLM provider
  maxCharsPerBlock: 3000,     // cap per thinking/text block before truncation
  llm: {
    enabled: false,
    baseURL: '',              // e.g. http://127.0.0.1:8787/v1 for local DeepSeek proxy
    apiKey: '',
    model: 'deepseek-chat'
  }
};

function loadConfig() {
  try {
    if (existsSync(CONFIG_PATH)) {
      const saved = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
      return {
        ...DEFAULT_CONFIG,
        ...saved,
        llm: { ...DEFAULT_CONFIG.llm, ...(saved.llm || {}) }
      };
    }
  } catch { /* ignore */ }
  return { ...DEFAULT_CONFIG };
}

// ── HTTP helpers (use curl for proxy-awareness + Windows encoding safety) ─────

/** GET a URL, return body as string. */
function curlGet(url) {
  const buf = execFileSync('curl', [
    '-s', '-L', '--max-time', '15', '--compressed',
    '-A', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    url
  ], { encoding: 'buffer', stdio: ['pipe', 'pipe', 'pipe'] });
  return buf.toString('utf8');
}

/** POST JSON, return parsed response object. */
function curlPostJSON(url, body, extraHeaders = []) {
  const buf = execFileSync('curl', [
    '-s', '-L', '--max-time', '30',
    '-X', 'POST',
    '-H', 'Content-Type: application/json',
    ...extraHeaders.flatMap(h => ['-H', h]),
    '-d', JSON.stringify(body),
    url
  ], { encoding: 'buffer', stdio: ['pipe', 'pipe', 'pipe'] });
  return JSON.parse(buf.toString('utf8'));
}

/** POST form-encoded body, return parsed response object. */
function curlPostForm(url, formBody, extraHeaders = []) {
  const buf = execFileSync('curl', [
    '-s', '-L', '--max-time', '30',
    '-X', 'POST',
    '-H', 'Content-Type: application/x-www-form-urlencoded',
    ...extraHeaders.flatMap(h => ['-H', h]),
    '-d', formBody,
    url
  ], { encoding: 'buffer', stdio: ['pipe', 'pipe', 'pipe'] });
  return JSON.parse(buf.toString('utf8'));
}

// ── Text protection (keep code / URLs verbatim through translation) ───────────

function protectText(text) {
  const savedParts = [];
  let idx = 0;
  // Fenced code blocks (``` ... ```)
  text = text.replace(/```[\s\S]*?```/g, m => {
    const tok = `\x00P${idx++}\x00`;
    savedParts.push({ tok, val: m });
    return tok;
  });
  // Inline code (`...`)
  text = text.replace(/`[^`\n]+`/g, m => {
    const tok = `\x00P${idx++}\x00`;
    savedParts.push({ tok, val: m });
    return tok;
  });
  // URLs
  text = text.replace(/https?:\/\/[^\s\])"'<>]+/g, m => {
    const tok = `\x00P${idx++}\x00`;
    savedParts.push({ tok, val: m });
    return tok;
  });
  return { text, savedParts };
}

function restoreText(text, savedParts) {
  for (const { tok, val } of savedParts) {
    text = text.split(tok).join(val);
  }
  return text;
}

// ── Chunk splitter (translation APIs have ~5 KB limits) ──────────────────────

function splitChunks(text, maxLen = 4000) {
  if (text.length <= maxLen) return [text];
  const chunks = [];
  const paras = text.split(/\n\n+/);
  let cur = '';
  for (const p of paras) {
    if (cur.length + p.length + 2 > maxLen) {
      if (cur) chunks.push(cur);
      // If a single paragraph is still too long, hard-split it
      if (p.length > maxLen) {
        for (let i = 0; i < p.length; i += maxLen) chunks.push(p.slice(i, i + maxLen));
        cur = '';
      } else {
        cur = p;
      }
    } else {
      cur = cur ? cur + '\n\n' + p : p;
    }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

// ── Translation providers ─────────────────────────────────────────────────────

/** Google Translate (unofficial, free, no key). Requires proxy from mainland China. */
function translateViaGoogle(text, targetLang) {
  const chunks = splitChunks(text);
  return chunks.map(chunk => {
    const url =
      'https://translate.googleapis.com/translate_a/single' +
      `?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang)}&dt=t` +
      `&q=${encodeURIComponent(chunk)}`;
    const raw = curlGet(url);
    const data = JSON.parse(raw);
    if (!Array.isArray(data[0])) throw new Error('Google: unexpected response shape');
    return data[0].filter(x => x && x[0]).map(x => x[0]).join('');
  }).join('\n\n');
}

// Bing session cache (tokens valid ~45 min)
let bingSession = null;

/** Bing Translator (unofficial, free, no key). Token-scrape from bing.com/translator. */
function translateViaBing(text, targetLang) {
  if (!bingSession || Date.now() > bingSession.exp) {
    const page = curlGet('https://www.bing.com/translator');
    const igM = page.match(/IG:"([A-Za-z0-9]+)"/);
    const parM = page.match(/params_AbusePreventionHelper\s*=\s*\[(\d+),"([^"]+)",(\d+)\]/);
    if (!igM || !parM) throw new Error('Bing: failed to scrape session tokens');
    bingSession = {
      ig: igM[1],
      key: parM[1],
      token: parM[2],
      exp: Date.now() + 45 * 60 * 1000
    };
  }

  const target = targetLang.startsWith('zh') ? 'zh-Hans' : targetLang;
  const chunks = splitChunks(text);
  return chunks.map(chunk => {
    const formBody =
      `fromLang=auto-detect` +
      `&text=${encodeURIComponent(chunk)}` +
      `&to=${encodeURIComponent(target)}` +
      `&token=${encodeURIComponent(bingSession.token)}` +
      `&key=${encodeURIComponent(bingSession.key)}`;
    try {
      const res = curlPostForm(
        `https://www.bing.com/ttranslatev3?isVertical=1` +
        `&IG=${bingSession.ig}&IID=translator.5027`,
        formBody,
        ['User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64)']
      );
      if (!res[0]?.translations?.[0]?.text) {
        bingSession = null; // invalidate so next call re-scrapes
        throw new Error('Bing: unexpected response');
      }
      return res[0].translations[0].text;
    } catch (e) {
      bingSession = null;
      throw e;
    }
  }).join('\n\n');
}

/** Any OpenAI-compatible endpoint (also works with Anthropic via adapter). */
function translateViaLLM(text, targetLang, llmCfg) {
  if (!llmCfg.baseURL) throw new Error('LLM: baseURL not configured');
  const headers = llmCfg.apiKey ? [`Authorization: Bearer ${llmCfg.apiKey}`] : [];
  const res = curlPostJSON(
    `${llmCfg.baseURL.replace(/\/$/, '')}/chat/completions`,
    {
      model: llmCfg.model || 'deepseek-chat',
      messages: [
        {
          role: 'system',
          content:
            `You are a translation engine. Translate the user message to ${targetLang}. ` +
            'Output ONLY the translation. Preserve formatting, markdown, code blocks, ' +
            'file paths, URLs, and technical identifiers verbatim.'
        },
        { role: 'user', content: text }
      ],
      max_tokens: 4096,
      temperature: 0.1,
      stream: false
    },
    headers
  );
  const content = res?.choices?.[0]?.message?.content;
  if (!content) throw new Error(`LLM: empty response — ${JSON.stringify(res).slice(0, 200)}`);
  return content;
}

// ── Dispatcher: try providers in order, fallback on error ────────────────────

function translateText(text, cfg) {
  if (!text || !text.trim()) return '';

  // Protect code blocks, inline code, and URLs from translation
  const { text: protectedText, savedParts } = protectText(text);

  // Build provider list
  const chain = [...(cfg.providers || ['google', 'bing'])];
  if (cfg.llm?.enabled && !chain.includes('llm')) chain.push('llm');

  const errors = [];
  for (const provider of chain) {
    try {
      let result;
      if (provider === 'google')      result = translateViaGoogle(protectedText, cfg.targetLang);
      else if (provider === 'bing')   result = translateViaBing(protectedText, cfg.targetLang);
      else if (provider === 'llm')    result = translateViaLLM(protectedText, cfg.targetLang, cfg.llm);
      else continue;
      return restoreText(result, savedParts);
    } catch (e) {
      errors.push(`${provider}: ${e.message}`);
    }
  }
  throw new Error(`All providers failed — ${errors.join(' | ')}`);
}

// ── Transcript helpers ────────────────────────────────────────────────────────

/** Flatten a content block array into { thinking, text } strings. */
function extractBlocks(content) {
  if (!Array.isArray(content)) {
    return { thinking: '', text: typeof content === 'string' ? content : '' };
  }
  const thinkingParts = content
    .filter(b => b.type === 'thinking' && b.thinking)
    .map(b => b.thinking);
  const textParts = content
    .filter(b => b.type === 'text' && b.text)
    .map(b => b.text);
  return {
    thinking: thinkingParts.join('\n\n'),
    text: textParts.join('\n\n')
  };
}

/** Truncate text and append a note if it exceeds the configured limit. */
function maybeLimit(text, maxChars) {
  if (!maxChars || text.length <= maxChars) return text;
  return text.slice(0, maxChars) + `\n\n*(内容已截断，仅展示前 ${maxChars} 字符)*`;
}

// ── stdin reader ──────────────────────────────────────────────────────────────

function readStdin() {
  return new Promise((resolve, reject) => {
    let raw = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => { raw += chunk; });
    process.stdin.on('end', () => resolve(raw));
    process.stdin.on('error', reject);
  });
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  const raw = await readStdin();
  if (!raw.trim()) { process.stdout.write('{}'); return; }

  let hookData;
  try { hookData = JSON.parse(raw); } catch {
    process.stdout.write('{}'); return;
  }

  const cfg = loadConfig();
  if (!cfg.enabled) { process.stdout.write('{}'); return; }

  // ZCode / Claude Code passes the conversation as transcript or messages
  const transcript = hookData.transcript || hookData.messages || [];
  const assistantMsgs = transcript.filter(m => m.role === 'assistant');
  if (assistantMsgs.length === 0) { process.stdout.write('{}'); return; }

  // Which turns to translate
  const toTranslate = cfg.translateAllTurns
    ? assistantMsgs
    : [assistantMsgs[assistantMsgs.length - 1]];

  const outputParts = [];

  for (let i = 0; i < toTranslate.length; i++) {
    const msg = toTranslate[i];
    const { thinking, text } = extractBlocks(msg.content);
    const turnLabel = cfg.translateAllTurns && toTranslate.length > 1
      ? ` (第 ${assistantMsgs.indexOf(msg) + 1}/${assistantMsgs.length} 轮)`
      : '';

    // ── Thinking / COT ──────────────────────────────────────────────────────
    if (cfg.translateThinking && thinking) {
      const limited = maybeLimit(thinking, cfg.maxCharsPerBlock);
      let translated;
      try {
        translated = translateText(limited, cfg);
      } catch (e) {
        translated = `⚠️ 翻译失败: ${e.message}`;
      }
      outputParts.push(`### 🧠 思维链（COT）译文${turnLabel}\n\n${translated}`);
    }

    // ── Response body ───────────────────────────────────────────────────────
    if (cfg.translateBody && text) {
      const limited = maybeLimit(text, cfg.maxCharsPerBlock);
      let translated;
      try {
        translated = translateText(limited, cfg);
      } catch (e) {
        translated = `⚠️ 翻译失败: ${e.message}`;
      }
      outputParts.push(`### 📝 正文译文${turnLabel}\n\n${translated}`);
    }
  }

  if (outputParts.length === 0) { process.stdout.write('{}'); return; }

  const additionalContext =
    `> 🌐 *[zcode-think-translate] 以下为自动翻译，仅供参考，不影响对话逻辑*\n\n` +
    outputParts.join('\n\n---\n\n');

  process.stdout.write(JSON.stringify({ additionalContext }));
}

main().catch(err => {
  process.stderr.write(`[zcode-think-translate] Fatal: ${err.message}\n`);
  process.stdout.write('{}');
});

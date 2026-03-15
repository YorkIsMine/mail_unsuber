import express from "express";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import OpenAI from "openai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

try {
  process.loadEnvFile(path.join(__dirname, ".env"));
} catch {
  // .env is optional
}

const PORT = Number(process.env.PORT || 3000);
const DB_PATH = path.join(__dirname, "unsubscribes.db");
const OAUTH_KEYS_PATH = path.join(__dirname, "credentials.json");
const TOKEN_PATH = path.join(__dirname, "token.json");
const GMAIL_CONFIG_DIR = path.join(__dirname, ".gmail-mcp");
const AUTH_SERVER_PORT = Number(process.env.GMAIL_AUTH_PORT || 3333);
const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-4.1-mini";
const GMAIL_MCP_HTTP_PORT = String(process.env.GMAIL_MCP_HTTP_PORT || "0");

const app = express();
app.use(express.static(path.join(__dirname, "public")));

const runState = {
  running: false,
  lastRunAt: null,
  lastResults: []
};

function sendSseEvent(res, event, payload) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function summarize(value, max = 240) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (!text) return "";
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function sqlEscape(value) {
  return String(value || "").replace(/'/g, "''");
}

function parseEmailAddress(fromHeader) {
  if (!fromHeader) return "";
  const bracket = fromHeader.match(/<([^>]+)>/);
  if (bracket?.[1]) return bracket[1].trim().toLowerCase();
  const plain = fromHeader.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  return plain?.[0]?.trim().toLowerCase() || "";
}

function extractDomain(email) {
  return (email.split("@")[1] || "").trim().toLowerCase();
}

function parseAsciiTable(text) {
  const lines = String(text || "").split("\n");
  const rowsMatch = lines.find((line) => /^Rows:\s*\d+/i.test(line));
  const rowCount = rowsMatch ? Number(rowsMatch.replace(/[^\d]/g, "")) : 0;

  const headerIndex = lines.findIndex((line) => line.includes("|") && !line.includes("---"));
  if (headerIndex === -1) {
    return { rowCount, rows: [] };
  }

  const headers = lines[headerIndex].split("|").map((part) => part.trim()).filter(Boolean);
  const rows = [];

  for (let i = headerIndex + 2; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || !line.includes("|")) continue;
    const parts = line.split("|").map((part) => part.trim());
    if (parts.length < headers.length) continue;
    const row = {};
    for (let j = 0; j < headers.length; j += 1) {
      row[headers[j]] = parts[j] ?? "";
    }
    rows.push(row);
  }

  return { rowCount, rows };
}

function parseSqliteRows(text) {
  try {
    const parsed = JSON.parse(String(text || ""));
    if (Array.isArray(parsed)) return parsed;
  } catch {
    // fallback below
  }
  return parseAsciiTable(text).rows;
}

function extractBodies(part, out = { text: "", html: "" }) {
  if (!part) return out;

  if (part.mimeType === "text/plain" && part.body?.data) {
    out.text += `${part.body.data}\n`;
  }

  if (part.mimeType === "text/html" && part.body?.data) {
    out.html += `${part.body.data}\n`;
  }

  if (Array.isArray(part.parts)) {
    for (const nested of part.parts) {
      extractBodies(nested, out);
    }
  }

  return out;
}

function stripHtml(html) {
  return String(html || "")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function findUnsubscribeUrl(text) {
  const normalized = String(text || "").replace(/&amp;/gi, "&");
  const urls = normalized.match(/https?:\/\/[^\s<>")']+/gi) || [];
  const preferred = urls.find((url) => /unsubscribe|optout|opt-out|remove|preferences/i.test(url));
  return preferred || urls[0] || "";
}

function extractHeaderValue(message, name) {
  const headers = message?.payload?.headers || [];
  const target = headers.find((h) => String(h?.name || "").toLowerCase() === name.toLowerCase());
  return target?.value || "";
}

function ensureZodLocaleCompat(log) {
  const source = path.join(__dirname, "node_modules", "zod", "v3", "locales", "en.js");
  if (!fs.existsSync(source)) {
    return;
  }

  const packageDirs = [
    path.join(__dirname, "node_modules", "mcp-sqlite-server", "node_modules", "zod"),
    path.join(
      __dirname,
      "node_modules",
      "@shinzolabs",
      "gmail-mcp",
      "node_modules",
      "@modelcontextprotocol",
      "sdk",
      "node_modules",
      "zod"
    )
  ];

  for (const packageDir of packageDirs) {
    const packageJson = path.join(packageDir, "package.json");
    if (!fs.existsSync(packageJson)) continue;

    const target = path.join(packageDir, "v3", "locales", "en.js");
    try {
      if (fs.existsSync(target)) continue;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
      if (typeof log === "function") {
        log({
          server: "system",
          tool: "compat_zod_locale",
          input: { target },
          result: "patched",
          status: "ok"
        });
      }
    } catch (error) {
      if (typeof log === "function") {
        log({
          server: "system",
          tool: "compat_zod_locale",
          input: { target },
          result: summarize(error?.message || String(error)),
          status: "error"
        });
      }
    }
  }
}

async function runCommand(command, args, env = {}, onLine = () => {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: __dirname,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"]
    });

    const handleChunk = (chunk) => {
      const text = String(chunk || "");
      for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (trimmed) onLine(trimmed);
      }
    };

    child.stdout.on("data", handleChunk);
    child.stderr.on("data", handleChunk);

    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${command} ${args.join(" ")} exited with code ${code}`));
      }
    });
  });
}

async function ensureGmailAuth(log) {
  if (!fs.existsSync(OAUTH_KEYS_PATH)) {
    throw new Error("credentials.json not found. Put Google OAuth credentials into /credentials.json");
  }

  fs.mkdirSync(GMAIL_CONFIG_DIR, { recursive: true });

  const gmailOauthFile = path.join(GMAIL_CONFIG_DIR, "gcp-oauth.keys.json");
  const gmailTokenFile = path.join(GMAIL_CONFIG_DIR, "credentials.json");

  fs.copyFileSync(OAUTH_KEYS_PATH, gmailOauthFile);

  if (fs.existsSync(TOKEN_PATH)) {
    fs.copyFileSync(TOKEN_PATH, gmailTokenFile);
  }

  if (!fs.existsSync(gmailTokenFile)) {
    log({
      server: "gmail",
      tool: "auth",
      input: { authPort: AUTH_SERVER_PORT },
      result: `Откройте URL из лога и завершите OAuth. Callback: http://localhost:${AUTH_SERVER_PORT}/oauth2callback`,
      status: "running"
    });

    await runCommand(
      "npx",
      ["-y", "@shinzolabs/gmail-mcp", "auth"],
      {
        MCP_CONFIG_DIR: GMAIL_CONFIG_DIR,
        AUTH_SERVER_PORT: String(AUTH_SERVER_PORT)
      },
      (line) => {
        log({
          server: "gmail",
          tool: "auth",
          input: {},
          result: summarize(line),
          status: "running"
        });
      }
    );
  }

  if (fs.existsSync(gmailTokenFile)) {
    fs.copyFileSync(gmailTokenFile, TOKEN_PATH);
  }
}

async function createMcpClient(name, command, args, env = {}) {
  const transport = new StdioClientTransport({
    command,
    args,
    env: { ...process.env, ...env }
  });

  const client = new Client(
    { name: `mail-unsuber-${name}`, version: "1.0.0" },
    { capabilities: {} }
  );

  await client.connect(transport);

  return {
    name,
    client,
    transport,
    async call(tool, input) {
      return client.callTool({ name: tool, arguments: input });
    },
    async close() {
      try {
        await client.close();
      } catch {
        // noop
      }
      try {
        await transport.close();
      } catch {
        // noop
      }
    }
  };
}

function parseGmailJson(toolResponse) {
  const text =
    toolResponse?.content
      ?.filter((item) => item?.type === "text")
      .map((item) => item.text)
      .join("\n") || "";

  return JSON.parse(text || "{}");
}

async function runAgent(send) {
  let step = 0;

  const emitLog = ({ tool, server, input, result, status }) => {
    step += 1;
    send("log", {
      step,
      tool,
      server,
      input,
      result,
      status
    });
  };

  if (!process.env.OPENAI_API_KEY) {
    throw new Error("OPENAI_API_KEY is required for tool-using agent mode");
  }

  const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

  ensureZodLocaleCompat(emitLog);
  await ensureGmailAuth(emitLog);

  const sqliteClient = await createMcpClient("sqlite", "npx", ["-y", "mcp-sqlite", DB_PATH]);
  const fetchClient = await createMcpClient("fetch", "npx", ["-y", "mcp-fetch-server"]);
  const gmailClient = await createMcpClient(
    "gmail",
    "npx",
    ["-y", "@shinzolabs/gmail-mcp"],
    {
      MCP_CONFIG_DIR: GMAIL_CONFIG_DIR,
      AUTH_SERVER_PORT: String(AUTH_SERVER_PORT),
      PORT: GMAIL_MCP_HTTP_PORT
    }
  );

  const extractToolText = (raw) =>
    raw?.content
      ?.filter((item) => item?.type === "text")
      .map((item) => item.text)
      .join("\n") || "";

  const callMcpTool = async ({ client, server, tool, mcpTool = tool, input }) => {
    try {
      const raw = await client.call(mcpTool, input);
      const text = extractToolText(raw);

      emitLog({
        server,
        tool,
        input,
        result: summarize(text),
        status: raw?.isError ? "error" : "ok"
      });

      if (raw?.isError) {
        throw new Error(text || `${server}:${tool} returned isError`);
      }

      return { raw, text };
    } catch (error) {
      emitLog({
        server,
        tool,
        input,
        result: summarize(error?.message || String(error)),
        status: "error"
      });
      throw error;
    }
  };

  const agentState = {
    processed: 0,
    total: 100,
    results: [],
    done: false,
    summary: ""
  };

  const pushResult = (payload = {}) => {
    const row = {
      sender: String(payload.sender || ""),
      method: String(payload.method || "unknown"),
      status: String(payload.status || "unknown"),
      date: payload.date ? new Date(payload.date).toISOString() : new Date().toISOString()
    };
    if (!row.sender) {
      return { ok: false, error: "sender is required" };
    }

    agentState.results.push(row);
    send("result", row);
    agentState.processed += 1;
    send("progress", { processed: agentState.processed, total: agentState.total });
    return { ok: true, row };
  };

  const openAiTools = [
    {
      type: "function",
      function: {
        name: "gmail_list_emails",
        description: "List latest Gmail emails from inbox.",
        parameters: {
          type: "object",
          properties: {
            maxResults: { type: "number", description: "Number of emails to retrieve, max 100." },
            q: { type: "string", description: "Optional Gmail query." }
          },
          additionalProperties: false
        }
      }
    },
    {
      type: "function",
      function: {
        name: "gmail_get_email",
        description: "Get full Gmail email by message id.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Gmail message id." },
            includeBodyHtml: { type: "boolean", description: "Whether to include html body." }
          },
          required: ["id"],
          additionalProperties: false
        }
      }
    },
    {
      type: "function",
      function: {
        name: "gmail_send_email",
        description: "Send email via Gmail.",
        parameters: {
          type: "object",
          properties: {
            to: { type: "array", items: { type: "string" } },
            subject: { type: "string" },
            body: { type: "string" },
            threadId: { type: "string" }
          },
          required: ["to", "subject", "body"],
          additionalProperties: false
        }
      }
    },
    {
      type: "function",
      function: {
        name: "fetch_get_url",
        description: "Fetch URL content. Use for unsubscribe links.",
        parameters: {
          type: "object",
          properties: {
            url: { type: "string" },
            max_length: { type: "number" }
          },
          required: ["url"],
          additionalProperties: false
        }
      }
    },
    {
      type: "function",
      function: {
        name: "sqlite_query",
        description: "Execute SQL on unsubscribes database.",
        parameters: {
          type: "object",
          properties: {
            sql: { type: "string" }
          },
          required: ["sql"],
          additionalProperties: false
        }
      }
    },
    {
      type: "function",
      function: {
        name: "report_result",
        description: "Report one processed sender result to UI and increment progress.",
        parameters: {
          type: "object",
          properties: {
            sender: { type: "string" },
            method: { type: "string" },
            status: { type: "string" },
            date: { type: "string" }
          },
          required: ["sender", "method", "status"],
          additionalProperties: false
        }
      }
    },
    {
      type: "function",
      function: {
        name: "set_progress",
        description: "Set progress values in UI.",
        parameters: {
          type: "object",
          properties: {
            processed: { type: "number" },
            total: { type: "number" }
          },
          additionalProperties: false
        }
      }
    },
    {
      type: "function",
      function: {
        name: "finish_run",
        description: "Signal agent finished.",
        parameters: {
          type: "object",
          properties: {
            summary: { type: "string" }
          },
          additionalProperties: false
        }
      }
    }
  ];

  const handlers = {
    gmail_list_emails: async (args = {}) => {
      const maxResults = Math.max(1, Math.min(100, Number(args.maxResults || 100)));
      agentState.total = maxResults;
      send("progress", { processed: agentState.processed, total: agentState.total });
      const { raw } = await callMcpTool({
        client: gmailClient,
        server: "gmail",
        tool: "list_emails",
        mcpTool: "list_messages",
        input: {
          maxResults,
          ...(args.q ? { q: String(args.q) } : {})
        }
      });
      const data = parseGmailJson(raw);
      return {
        messages: (data.messages || []).map((m) => ({ id: m.id, threadId: m.threadId })),
        resultSizeEstimate: data.resultSizeEstimate || (data.messages || []).length
      };
    },
    gmail_get_email: async (args = {}) => {
      const { raw } = await callMcpTool({
        client: gmailClient,
        server: "gmail",
        tool: "get_email",
        mcpTool: "get_message",
        input: {
          id: String(args.id || ""),
          includeBodyHtml: args.includeBodyHtml !== false
        }
      });
      const data = parseGmailJson(raw);
      const headers = data?.payload?.headers || [];
      const body = extractBodies(data?.payload || {});
      const bodyText = `${body.text || ""} ${stripHtml(body.html || "")}`.replace(/\s+/g, " ").trim();
      const compactHeaders = {};
      for (const key of ["From", "To", "Subject", "Date", "List-Unsubscribe", "Reply-To"]) {
        compactHeaders[key] = headers.find((h) => String(h?.name || "").toLowerCase() === key.toLowerCase())?.value || "";
      }

      return {
        id: data.id,
        threadId: data.threadId,
        labelIds: data.labelIds || [],
        snippet: data.snippet || "",
        headers: compactHeaders,
        bodyText: bodyText.slice(0, 6000),
        suggestedUnsubscribeUrl: findUnsubscribeUrl(`${compactHeaders["List-Unsubscribe"] || ""} ${bodyText}`)
      };
    },
    gmail_send_email: async (args = {}) => {
      const to = Array.isArray(args.to) ? args.to.map((x) => String(x)) : [];
      const { raw } = await callMcpTool({
        client: gmailClient,
        server: "gmail",
        tool: "send_email",
        mcpTool: "send_message",
        input: {
          to,
          subject: String(args.subject || "Unsubscribe"),
          body: String(args.body || "Please unsubscribe me from this mailing list."),
          ...(args.threadId ? { threadId: String(args.threadId) } : {})
        }
      });
      return parseGmailJson(raw);
    },
    fetch_get_url: async (args = {}) => {
      const { text } = await callMcpTool({
        client: fetchClient,
        server: "fetch",
        tool: "get_url",
        mcpTool: "fetch_html",
        input: {
          url: String(args.url || ""),
          max_length: Number(args.max_length || 6000)
        }
      });
      return {
        preview: String(text || "").slice(0, 4000),
        suggestedUnsubscribeUrl: findUnsubscribeUrl(text || "")
      };
    },
    sqlite_query: async (args = {}) => {
      const { text } = await callMcpTool({
        client: sqliteClient,
        server: "sqlite",
        tool: "query",
        input: {
          sql: String(args.sql || "")
        }
      });
      const rows = parseSqliteRows(text);
      return { rows, rowCount: rows.length };
    },
    report_result: async (args = {}) => pushResult(args),
    set_progress: async (args = {}) => {
      if (Number.isFinite(Number(args.total)) && Number(args.total) > 0) {
        agentState.total = Number(args.total);
      }
      if (Number.isFinite(Number(args.processed)) && Number(args.processed) >= 0) {
        agentState.processed = Number(args.processed);
      }
      send("progress", { processed: agentState.processed, total: agentState.total });
      return { ok: true, processed: agentState.processed, total: agentState.total };
    },
    finish_run: async (args = {}) => {
      agentState.done = true;
      agentState.summary = String(args.summary || "");
      return { ok: true };
    }
  };

  const systemPrompt = [
    "You are an autonomous unsubscribe agent with tool access.",
    "Goal: process latest 100 Gmail emails and unsubscribe from newsletters.",
    "Mandatory process:",
    "1) Create table unsubscribes(email, domain, method, status, created_at) via sqlite_query.",
    "2) Call gmail_list_emails with maxResults=100.",
    "3) For each message: gmail_get_email.",
    "4) Decide if it is a newsletter/mailing list.",
    "5) Before unsubscribe action, check sqlite_query whether sender/domain already exists in unsubscribes.",
    "6) If already unsubscribed: call report_result(sender, method='skip', status='already_unsubscribed').",
    "7) If newsletter and unsubscribe URL exists: call fetch_get_url, then insert sqlite row with method='list_unsubscribe_link'.",
    "8) If newsletter and no URL: call gmail_send_email with subject 'Unsubscribe', then insert sqlite row with method='email_unsubscribe_request'.",
    "9) If not newsletter: call report_result(sender, method='ignore', status='not_newsletter').",
    "10) For each handled email always call report_result.",
    "11) At the end call finish_run.",
    "Constraints:",
    "- Do not use tools outside this list.",
    "- Keep SQL valid for SQLite.",
    "- Do not process more than 100 emails."
  ].join("\n");

  try {
    let messages = [
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content:
          "Start now. Perform full unsubscribe workflow using tools. Keep tool calls deterministic and complete all required steps."
      }
    ];

    const maxTurns = Number(process.env.AGENT_MAX_TURNS || 220);
    for (let turn = 0; turn < maxTurns; turn += 1) {
      const completion = await openai.chat.completions.create({
        model: OPENAI_MODEL,
        temperature: 0,
        messages,
        tools: openAiTools,
        tool_choice: "auto"
      });

      const assistant = completion.choices?.[0]?.message;
      if (!assistant) {
        throw new Error("OpenAI returned empty assistant message");
      }

      if (assistant.content) {
        emitLog({
          server: "openai",
          tool: "assistant",
          input: { turn: turn + 1 },
          result: summarize(assistant.content, 400),
          status: "ok"
        });
      }

      messages.push({
        role: "assistant",
        content: assistant.content || "",
        ...(assistant.tool_calls ? { tool_calls: assistant.tool_calls } : {})
      });

      const toolCalls = assistant.tool_calls || [];
      if (toolCalls.length === 0) {
        if (agentState.done) break;
        continue;
      }

      for (const toolCall of toolCalls) {
        const toolName = toolCall.function?.name || "";
        const handler = handlers[toolName];
        if (!handler) {
          throw new Error(`Unknown agent tool: ${toolName}`);
        }

        let args = {};
        try {
          args = toolCall.function?.arguments ? JSON.parse(toolCall.function.arguments) : {};
        } catch (error) {
          throw new Error(`Invalid JSON arguments for ${toolName}: ${error?.message || String(error)}`);
        }

        const toolResult = await handler(args);
        messages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: typeof toolResult === "string" ? toolResult : JSON.stringify(toolResult)
        });
      }

      if (agentState.done) break;
    }

    if (fs.existsSync(path.join(GMAIL_CONFIG_DIR, "credentials.json"))) {
      fs.copyFileSync(path.join(GMAIL_CONFIG_DIR, "credentials.json"), TOKEN_PATH);
    }

    if (!agentState.done) {
      emitLog({
        server: "openai",
        tool: "finish_run",
        input: {},
        result: "agent stopped without explicit finish_run",
        status: "running"
      });
    }

    return agentState.results;
  } finally {
    await Promise.allSettled([sqliteClient.close(), fetchClient.close(), gmailClient.close()]);
  }
}

app.get("/api/status", (_req, res) => {
  res.json({
    running: runState.running,
    lastRunAt: runState.lastRunAt,
    lastResults: runState.lastResults
  });
});

app.get("/api/run", async (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  let closed = false;
  req.on("close", () => {
    closed = true;
  });

  const safeSend = (event, payload) => {
    if (closed) return;
    sendSseEvent(res, event, payload);
  };

  if (runState.running) {
    safeSend("error", { message: "Агент уже запущен" });
    res.end();
    return;
  }

  runState.running = true;
  safeSend("state", { running: true });

  try {
    const results = await runAgent(safeSend);
    runState.lastResults = results;
    runState.lastRunAt = new Date().toISOString();
    safeSend("done", {
      finishedAt: runState.lastRunAt,
      results
    });
  } catch (error) {
    safeSend("error", {
      message: error?.message || String(error)
    });
  } finally {
    runState.running = false;
    safeSend("state", { running: false });
    res.end();
  }
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});

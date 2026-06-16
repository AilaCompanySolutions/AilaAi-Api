require("dotenv").config();

const express = require("express");
const cors = require("cors");
const helmet = require("helmet");

const app = express();

// Se estiver atrás de proxy (Render, Railway, Vercel, Nginx etc.)
app.set("trust proxy", 1);

// =========================
// Config
// =========================
const PORT = Number(process.env.PORT || 3000);
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL || "openai/gpt-oss-20b:free";
const APP_NAME = process.env.APP_NAME || "Aila AI";
const MAX_PROMPT_LENGTH = Number(process.env.MAX_PROMPT_LENGTH || 2000);
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 30000);
const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS || 60000);
const MAX_REQUESTS_PER_WINDOW = Number(process.env.MAX_REQUESTS_PER_WINDOW || 20);

// =========================
// Middlewares
// =========================
app.disable("x-powered-by");
app.use(helmet());
app.use(cors({ origin: "*" }));
app.use(express.json({ limit: "50kb" }));
app.use(express.urlencoded({ extended: true }));

// =========================
// Rate limit simples por IP
// =========================
const hits = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [ip, info] of hits.entries()) {
    if (now - info.windowStart > RATE_LIMIT_WINDOW_MS) {
      hits.delete(ip);
    }
  }
}, RATE_LIMIT_WINDOW_MS).unref();

function rateLimit(req, res, next) {
  const ip =
    (req.headers["x-forwarded-for"] || "").toString().split(",")[0].trim() ||
    req.ip ||
    req.socket.remoteAddress ||
    "unknown";

  const now = Date.now();
  const current = hits.get(ip);

  if (!current || now - current.windowStart > RATE_LIMIT_WINDOW_MS) {
    hits.set(ip, { windowStart: now, count: 1 });
    return next();
  }

  if (current.count >= MAX_REQUESTS_PER_WINDOW) {
    return res.status(429).json({
      success: false,
      error: {
        message: "Muitas requisições. Tente novamente em instantes.",
      },
    });
  }

  current.count += 1;
  hits.set(ip, current);
  next();
}

app.use(rateLimit);

// =========================
// Helpers
// =========================
function cleanText(value) {
  if (typeof value !== "string") return "";
  return value.replace(/\0/g, "").trim();
}

function validatePrompt(prompt) {
  const text = cleanText(prompt);

  if (!text) {
    return { ok: false, message: "O prompt é obrigatório." };
  }

  if (text.length > MAX_PROMPT_LENGTH) {
    return {
      ok: false,
      message: `O prompt passou do limite de ${MAX_PROMPT_LENGTH} caracteres.`,
    };
  }

  return { ok: true, value: text };
}

function normalizeMessages(messages) {
  if (!Array.isArray(messages)) return [];

  return messages
    .filter((m) => m && typeof m === "object")
    .map((m) => ({
      role: ["system", "user", "assistant"].includes(m.role) ? m.role : "user",
      content: cleanText(m.content),
    }))
    .filter((m) => m.content.length > 0);
}

async function callOpenRouter(messages, stream = false) {
  if (!OPENROUTER_API_KEY) {
    const err = new Error("OPENROUTER_API_KEY não configurada.");
    err.status = 500;
    throw err;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${OPENROUTER_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: OPENROUTER_MODEL,
        messages,
        temperature: 0.7,
        stream,
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      const raw = await response.text().catch(() => "");
      let details = raw;

      try {
        details = JSON.parse(raw);
      } catch {}

      const err = new Error(
        (details && details.error && details.error.message) ||
        (details && details.message) ||
        `Falha na OpenRouter (${response.status})`
      );
      err.status = response.status;
      err.details = details;
      throw err;
    }

    return response;
  } finally {
    clearTimeout(timeout);
  }
}

async function readJson(response) {
  const data = await response.json();
  const content = data?.choices?.[0]?.message?.content ?? "";
  return { data, content };
}

function sendError(res, err) {
  const status = Number(err.status || 500);

  res.status(status).json({
    success: false,
    error: {
      message: err.message || "Erro interno.",
      ...(process.env.NODE_ENV !== "production" && err.details
        ? { details: err.details }
        : {}),
    },
  });
}

// =========================
// Routes
// =========================
app.get("/", (req, res) => {
  res.json({
    success: true,
    app: APP_NAME,
    status: "online",
    endpoints: {
      health: "/health",
      text: "/text/:prompt",
      chat: "POST /chat",
      stream: "/stream/:prompt",
    },
  });
});

app.get("/health", (req, res) => {
  res.json({
    success: true,
    status: "ok",
    timestamp: new Date().toISOString(),
    app: APP_NAME,
  });
});

// URL simples: /text/Olá%20mundo
app.get("/text/:prompt", async (req, res, next) => {
  try {
    const result = validatePrompt(req.params.prompt);
    if (!result.ok) {
      return res.status(400).json({
        success: false,
        error: { message: result.message },
      });
    }

    const response = await callOpenRouter([
      { role: "system", content: "Você é uma IA útil, clara e objetiva." },
      { role: "user", content: result.value },
    ], false);

    const { content } = await readJson(response);

    res.json({
      success: true,
      prompt: result.value,
      response: content,
      model: OPENROUTER_MODEL,
    });
  } catch (err) {
    next(err);
  }
});

// POST para chat
app.post("/chat", async (req, res, next) => {
  try {
    const messages = normalizeMessages(req.body?.messages);

    if (messages.length === 0) {
      return res.status(400).json({
        success: false,
        error: {
          message: "Envie um array 'messages' com pelo menos uma mensagem válida.",
          example: [
            { role: "system", content: "Você é útil." },
            { role: "user", content: "Olá" },
          ],
        },
      });
    }

    const response = await callOpenRouter(messages, false);
    const { content } = await readJson(response);

    res.json({
      success: true,
      response: content,
      model: OPENROUTER_MODEL,
    });
  } catch (err) {
    next(err);
  }
});

// Streaming SSE: /stream/Olá%20mundo
app.get("/stream/:prompt", async (req, res, next) => {
  const result = validatePrompt(req.params.prompt);
  if (!result.ok) {
    return res.status(400).json({
      success: false,
      error: { message: result.message },
    });
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  req.on("close", () => {
    controller.abort();
  });

  try {
    const upstream = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${OPENROUTER_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: OPENROUTER_MODEL,
        messages: [
          { role: "system", content: "Você é uma IA útil, clara e objetiva." },
          { role: "user", content: result.value },
        ],
        temperature: 0.7,
        stream: true,
      }),
      signal: controller.signal,
    });

    if (!upstream.ok) {
      const raw = await upstream.text().catch(() => "");
      return res.status(upstream.status).json({
        success: false,
        error: {
          message: raw || `Falha no streaming (${upstream.status})`,
        },
      });
    }

    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    if (res.flushHeaders) res.flushHeaders();

    if (!upstream.body) {
      return res.status(500).json({
        success: false,
        error: { message: "Resposta em streaming indisponível." },
      });
    }

    const reader = upstream.body.getReader();
    const decoder = new TextDecoder("utf-8");

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(decoder.decode(value, { stream: true }));
    }

    res.end();
  } catch (err) {
    if (controller.signal.aborted) {
      return;
    }
    next(err);
  } finally {
    clearTimeout(timeout);
  }
});

// 404
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: { message: "Rota não encontrada." },
  });
});

// Handler de erro
app.use((err, req, res, next) => {
  console.error(err);
  sendError(res, err);
});

app.listen(PORT, () => {
  console.log(`${APP_NAME} rodando na porta ${PORT}`);
});
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { URL } = require("node:url");

const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;
const AI_MODEL = "gemini-3.5-flash-lite";
const AI_BASE = process.env.MANUS_API_URL || process.env.BUILT_IN_FORGE_API_URL || "https://forge.manus.ai";
const AI_KEY = process.env.MANUS_API_KEY || process.env.BUILT_IN_FORGE_API_KEY || "";
const MAX_BODY = 64 * 1024;
const AI_RATE_WINDOW_MS = 60 * 1000;
const AI_RATE_LIMIT = 30;
const aiRateBuckets = new Map();

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
};

function send(res, status, body, headers = {}) {
  const payload = Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  res.writeHead(status, {
    "Content-Type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json; charset=utf-8",
    "Content-Length": payload.length,
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(payload);
}

function json(res, status, body) {
  send(res, status, body, { "Access-Control-Allow-Origin": "same-origin" });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error("request_too_large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(new Error("invalid_json"));
      }
    });
    req.on("error", reject);
  });
}

function cleanText(value, max = 120) {
  return String(value ?? "").trim().slice(0, max);
}

function allowAiRequest(req) {
  const now = Date.now();
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  const key = forwarded || req.socket.remoteAddress || "unknown";
  const recent = (aiRateBuckets.get(key) || []).filter((time) => now - time < AI_RATE_WINDOW_MS);
  if (recent.length >= AI_RATE_LIMIT) {
    aiRateBuckets.set(key, recent);
    return false;
  }
  recent.push(now);
  aiRateBuckets.set(key, recent);
  if (aiRateBuckets.size > 1000) {
    for (const [bucketKey, times] of aiRateBuckets) {
      if (!times.some((time) => now - time < AI_RATE_WINDOW_MS)) aiRateBuckets.delete(bucketKey);
    }
  }
  return true;
}

function extractJson(text) {
  const raw = String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
  try { return JSON.parse(raw); } catch {}
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start >= 0 && end > start) return JSON.parse(raw.slice(start, end + 1));
  throw new Error("invalid_ai_json");
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function validateQuestion(data, target) {
  const sentence = cleanText(data?.sentence, 500);
  const translation = cleanText(data?.translation, 240);
  const explanation = cleanText(data?.explanation, 300);
  const lowerTarget = target.toLowerCase();
  if (!sentence || !translation || !explanation) throw new Error("incomplete_ai_question");
  if (sentence.split(/\s+/).length < 5 || sentence.split(/\s+/).length > 32) throw new Error("sentence_length_invalid");
  const targetRegex = new RegExp(`(?<![A-Za-z])${escapeRegExp(lowerTarget)}(?![A-Za-z])`, "gi");
  const matches = [...sentence.matchAll(targetRegex)];
  if (!matches.length) throw new Error("target_missing_from_sentence");
  if (matches.length !== 1) throw new Error("target_repeated");
  const index = matches[0].index ?? -1;
  if (!/[A-Za-z]/.test(sentence.slice(0, index)) || !/[A-Za-z]/.test(sentence.slice(index + target.length))) {
    throw new Error("target_at_sentence_edge");
  }
  return { sentence, translation, explanation, answer: target };
}

async function callAi(word) {
  if (process.env.EXAM_AI_MODE === "mock") {
    return {
      ...validateQuestion({
        sentence: `The teacher asked the class to use ${word.en} in a sentence today.`,
        translation: `老師請全班今天用「${word.en}」造一個句子。`,
        explanation: "這是測試模式的 AI 回應，用來驗證網站流程。",
      }, word.en),
      mode: "mock",
    };
  }
  if (!AI_KEY) throw new Error("ai_key_unavailable");

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  const prompt = {
    target_word: word.en,
    part_of_speech: word.pos || "unknown",
    meaning_zh_tw: word.ch || "",
    difficulty: word.level || "mixed",
  };
  try {
    const response = await fetch(`${AI_BASE.replace(/\/$/, "")}/v1/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${AI_KEY}` },
      body: JSON.stringify({
        model: AI_MODEL,
        max_tokens: 320,
        messages: [
          {
            role: "system",
            content: "你是英文段考出題老師。只輸出一個 JSON 物件，不要 Markdown 或其他文字。sentence 必須是 7 到 28 個英文單字的自然句子，目標單字必須原樣出現且只出現一次，放在句子中間，不要放在第一個或最後一個單字。最重要的是：句子必須提供足夠的語意線索，讓學生能從動作、原因、結果、對比、固定搭配或生活情境推導出目標單字；不可使用『老師把單字寫在黑板上』、『請用這個字造句』或其他把任何單字都能直接代入的萬用句型。句子不可直接用同義中文音譯提示答案，也不要在句中重複目標字。translation 與 explanation 使用繁體中文，explanation 要指出推導答案的關鍵線索。",
          },
          {
            role: "user",
            content: `請依照以下資料出一題真正能靠語意推導的單字填空題。先在心中判斷單字意思與常見搭配，再設計只有該字最合理的情境；不要只是把單字塞進萬用句型。請只回傳 {"sentence":"...","translation":"...","explanation":"..."}：\n${JSON.stringify(prompt)}`,
          },
        ],
      }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload.error) throw new Error(payload.error?.message || `ai_http_${response.status}`);
    const content = payload?.choices?.[0]?.message?.content;
    return { ...validateQuestion(extractJson(content), word.en), mode: "ai" };
  } finally {
    clearTimeout(timeout);
  }
}

async function handleGenerate(req, res) {
  try {
    if (!allowAiRequest(req)) {
      json(res, 429, { ok: false, error: "rate_limited", message: "出題請求太頻繁，請稍後再試。" });
      return;
    }
    const body = await readBody(req);
    const input = body.word && typeof body.word === "object" ? body.word : body;
    const word = {
      en: cleanText(input.en, 80),
      ch: cleanText(input.ch, 160),
      pos: cleanText(input.pos, 40),
      level: cleanText(body.level, 40) || "mixed",
    };
    if (!word.en || !word.ch) {
      json(res, 400, { ok: false, error: "word_required", message: "需要英文單字與中文意思。" });
      return;
    }
    const question = await callAi(word);
    json(res, 200, { ok: true, question });
  } catch (error) {
    const code = error?.name === "AbortError" ? "ai_timeout" : (error?.message || "ai_unavailable");
    const status = code === "invalid_json" ? 400 : code === "request_too_large" ? 413 : 503;
    const message = status === 400 ? "請求格式不是有效的 JSON。" : status === 413 ? "請求內容過大。" : "AI 題目暫時無法產生，請使用離線備援題目。";
    console.warn(`[exam-ai] ${code}`);
    json(res, status, { ok: false, error: status === 503 ? "ai_unavailable" : code, message });
  }
}

function safeFilePath(pathname) {
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return null; }
  if (decoded.includes("\\") || decoded.includes("..")) return null;
  const relative = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  const filePath = path.resolve(ROOT, relative);
  return filePath.startsWith(ROOT + path.sep) ? filePath : null;
}

function serveStatic(req, res, pathname) {
  const filePath = safeFilePath(pathname);
  if (!filePath) return send(res, 400, "Bad Request");
  fs.stat(filePath, (statError, stat) => {
    if (!statError && stat.isDirectory()) return serveStatic(req, res, `${pathname.replace(/\/$/, "")}/index.html`);
    fs.readFile(filePath, (error, data) => {
      if (error) return send(res, 404, "Not Found");
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=300" });
      res.end(req.method === "HEAD" ? undefined : data);
    });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  if (req.method === "OPTIONS") {
    res.writeHead(204, { "Access-Control-Allow-Origin": "same-origin", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Allow-Methods": "GET,POST,OPTIONS" });
    res.end();
    return;
  }
  if (req.method === "GET" && url.pathname === "/health") {
    json(res, 200, { ok: true, service: "english-hero", aiModel: AI_MODEL });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/generate-sentence") {
    await handleGenerate(req, res);
    return;
  }
  if (req.method === "GET" || req.method === "HEAD") {
    serveStatic(req, res, url.pathname);
    return;
  }
  send(res, 405, "Method Not Allowed");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`English Hero listening on http://0.0.0.0:${PORT}`);
});

module.exports = { server, extractJson, validateQuestion, callAi };

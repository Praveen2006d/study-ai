require("dotenv").config();
const dns = require("dns");
dns.setServers(["8.8.8.8", "1.1.1.1"]);

const express = require("express");
const multer = require("multer");
const pdf = require("pdf-parse");
const path = require("path");
const crypto = require("crypto");
const { MongoClient } = require("mongodb");

const app = express();
app.use(express.json({ limit: "2mb" }));
app.use(
  express.static(path.join(__dirname, "public"), {
    etag: false,
    lastModified: false,
    setHeaders: (res) => res.setHeader("Cache-Control", "no-store"),
  }),
);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

// Groq tries these models in order, so one retired model never breaks the app
const GROQ_MODELS = [
  ...new Set(
    [
      process.env.GROQ_MODEL,
      "openai/gpt-oss-20b",
      "llama-3.1-8b-instant",
    ].filter(Boolean),
  ),
];
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";

/* ================= MongoDB ================= */
let users, sessions, history, quizResults;
async function connectDB() {
  if (!process.env.MONGODB_URI)
    throw new Error("MONGODB_URI is missing. Add it to your .env file.");
  const client = new MongoClient(process.env.MONGODB_URI);
  await client.connect();
  const db = client.db("studyai");
  users = db.collection("users");
  sessions = db.collection("sessions");
  history = db.collection("history");
  quizResults = db.collection("quizResults");
  await users.createIndex({ email: 1 }, { unique: true });
  await sessions.createIndex({ token: 1 }, { unique: true });
  await sessions.createIndex(
    { createdAt: 1 },
    { expireAfterSeconds: 60 * 60 * 24 * 30 },
  ); // sessions last 30 days
  await history.createIndex({ userId: 1, time: -1 });
  await quizResults.createIndex({ userId: 1, time: -1 });
  console.log("MongoDB connected");
}

const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 64).toString("hex");
const publicUser = (u) => ({
  id: u.id,
  name: u.name,
  email: u.email,
  created: u.created,
});
const fail = (msg, status = 400) => Object.assign(new Error(msg), { status });

async function newSession(userId) {
  const token = crypto.randomBytes(32).toString("hex");
  await sessions.insertOne({ token, userId, createdAt: new Date() });
  return token;
}
async function addHistory(userId, type, input, output) {
  await history.insertOne({
    id: crypto.randomUUID(),
    userId,
    type,
    input: String(input).slice(0, 200),
    output: String(output).slice(0, 6000),
    time: new Date().toISOString(),
  });
  // keep only the latest 200 items per user
  const old = await history
    .find({ userId })
    .sort({ time: -1 })
    .skip(200)
    .project({ _id: 1 })
    .toArray();
  if (old.length)
    await history.deleteMany({ _id: { $in: old.map((o) => o._id) } });
}

/* ================= Auth middleware ================= */
async function auth(req, res, next) {
  try {
    const token = (req.headers.authorization || "").replace("Bearer ", "");
    const s = token && (await sessions.findOne({ token }));
    const user = s && (await users.findOne({ id: s.userId }));
    if (!user) return res.status(401).json({ error: "Please log in." });
    req.user = user;
    req.token = token;
    next();
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}

/* ================= AI: Groq (primary) + Gemini (backup) ================= */
async function callGroq(messages, { json, system }) {
  if (!process.env.GROQ_API_KEY) throw new Error("GROQ_API_KEY missing");
  const msgs = [];
  if (system) msgs.push({ role: "system", content: system });
  messages.forEach((m) =>
    msgs.push({
      role: m.role === "model" ? "assistant" : "user",
      content: m.text,
    }),
  );

  let lastErr;
  for (const model of GROQ_MODELS) {
    try {
      const body = { model, messages: msgs, temperature: 0.6 };
      if (json) body.response_format = { type: "json_object" };
      const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
        },
        body: JSON.stringify(body),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error?.message || "Groq API error");
      return data.choices?.[0]?.message?.content || "";
    } catch (e) {
      lastErr = e;
      console.warn(`Groq model ${model} failed:`, e.message);
    }
  }
  throw lastErr;
}

async function callGemini(messages, { json, system }) {
  if (!process.env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY missing");
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
  const body = {
    contents: messages.map((m) => ({
      role: m.role,
      parts: [{ text: m.text }],
    })),
    generationConfig: {},
  };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  if (json) body.generationConfig.responseMimeType = "application/json";
  const r = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": process.env.GEMINI_API_KEY,
    },
    body: JSON.stringify(body),
  });
  const data = await r.json();
  if (!r.ok) throw new Error(data.error?.message || "Gemini API error");
  return (data.candidates?.[0]?.content?.parts || [])
    .map((p) => p.text || "")
    .join("");
}

async function generate(messages, opts = {}) {
  try {
    return await callGroq(messages, opts);
  } catch (groqErr) {
    console.warn("Groq failed -> using Gemini:", groqErr.message);
    try {
      return await callGemini(messages, opts);
    } catch (gemErr) {
      throw new Error(
        `Both AI providers failed. Groq: ${groqErr.message} | Gemini: ${gemErr.message}`,
      );
    }
  }
}
const ask = (prompt, opts) => generate([{ role: "user", text: prompt }], opts);

const route = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (e) {
    console.error(e.message);
    res.status(e.status || 500).json({ error: e.message });
  }
};

/* ================= Auth routes ================= */
app.post(
  "/api/register",
  route(async (req) => {
    const { name, email, password } = req.body;
    if (!name || !name.trim()) throw fail("Enter your name.");
    if (!/^\S+@\S+\.\S+$/.test(email || "")) throw fail("Enter a valid email.");
    if (!password || password.length < 6)
      throw fail("Password must be at least 6 characters.");
    const em = email.toLowerCase().trim();
    const salt = crypto.randomBytes(16).toString("hex");
    const user = {
      id: crypto.randomUUID(),
      name: name.trim(),
      email: em,
      salt,
      hash: hashPw(password, salt),
      created: new Date().toISOString(),
    };
    try {
      await users.insertOne(user);
    } catch (e) {
      if (e.code === 11000)
        throw fail("Email already registered. Please log in.");
      throw e;
    }
    return { token: await newSession(user.id), user: publicUser(user) };
  }),
);

app.post(
  "/api/login",
  route(async (req) => {
    const { email, password } = req.body;
    const user = await users.findOne({
      email: (email || "").toLowerCase().trim(),
    });
    if (!user) throw fail("Wrong email or password.");
    const a = Buffer.from(hashPw(password || "", user.salt), "hex");
    const b = Buffer.from(user.hash, "hex");
    if (!crypto.timingSafeEqual(a, b)) throw fail("Wrong email or password.");
    return { token: await newSession(user.id), user: publicUser(user) };
  }),
);

/* ================= Google login (optional) ================= */
app.get("/api/config", (req, res) =>
  res.json({ googleClientId: process.env.GOOGLE_CLIENT_ID || "" }),
);

app.post(
  "/api/google",
  route(async (req) => {
    const { credential } = req.body;
    if (!credential || !process.env.GOOGLE_CLIENT_ID)
      throw fail("Google login is not configured.");
    const r = await fetch(
      "https://oauth2.googleapis.com/tokeninfo?id_token=" +
        encodeURIComponent(credential),
    );
    const info = await r.json();
    if (
      !r.ok ||
      info.aud !== process.env.GOOGLE_CLIENT_ID ||
      info.email_verified !== "true"
    )
      throw fail("Google sign-in failed.");
    const em = info.email.toLowerCase();
    let user = await users.findOne({ email: em });
    if (!user) {
      const salt = crypto.randomBytes(16).toString("hex");
      user = {
        id: crypto.randomUUID(),
        name: info.name || em.split("@")[0],
        email: em,
        salt,
        hash: hashPw(crypto.randomBytes(24).toString("hex"), salt),
        created: new Date().toISOString(),
      };
      await users.insertOne(user);
    }
    return { token: await newSession(user.id), user: publicUser(user) };
  }),
);

app.get(
  "/api/me",
  auth,
  route(async (req) => ({ user: publicUser(req.user) })),
);

app.post(
  "/api/logout",
  auth,
  route(async (req) => {
    await sessions.deleteOne({ token: req.token });
    return { ok: true };
  }),
);

/* ================= History + dashboard routes ================= */
app.get(
  "/api/history",
  auth,
  route(async (req) => {
    const items = await history
      .find({ userId: req.user.id }, { projection: { _id: 0 } })
      .sort({ time: -1 })
      .limit(200)
      .toArray();
    return { items };
  }),
);

app.delete(
  "/api/history",
  auth,
  route(async (req) => {
    await history.deleteMany({ userId: req.user.id });
    await quizResults.deleteMany({ userId: req.user.id });
    return { ok: true };
  }),
);

app.post(
  "/api/quiz-result",
  auth,
  route(async (req) => {
    const correct = Number(req.body.correct),
      total = Number(req.body.total);
    if (!(total > 0 && total <= 50) || !(correct >= 0) || correct > total)
      throw fail("Invalid quiz result.");
    await quizResults.insertOne({
      userId: req.user.id,
      correct,
      total,
      time: new Date().toISOString(),
    });
    return { ok: true };
  }),
);

app.get(
  "/api/quiz-results",
  auth,
  route(async (req) => {
    const items = await quizResults
      .find({ userId: req.user.id }, { projection: { _id: 0 } })
      .sort({ time: -1 })
      .limit(200)
      .toArray();
    return { items };
  }),
);

/* ================= Feature routes (login required) ================= */
app.post(
  "/api/upload",
  auth,
  upload.single("file"),
  route(async (req) => {
    if (!req.file) throw new Error("No file uploaded");
    const name = req.file.originalname.toLowerCase();
    let text = "";
    if (name.endsWith(".pdf")) text = (await pdf(req.file.buffer)).text;
    else if (name.endsWith(".txt") || name.endsWith(".md"))
      text = req.file.buffer.toString("utf8");
    else throw new Error("Only PDF, TXT or MD files are supported");
    return { text: text.trim().slice(0, 30000) };
  }),
);

app.post(
  "/api/summarize",
  auth,
  route(async (req) => {
    const { text } = req.body;
    if (!text || text.trim().length < 20)
      throw new Error("Please provide some notes (at least a few sentences).");
    const result = await ask(
      `Summarize the following study notes for a student. Give a short paragraph, then 4-6 bullet points of key takeaways (use "- " bullets).\n\nNOTES:\n${text.slice(0, 30000)}`,
    );
    await addHistory(req.user.id, "Summary", text.slice(0, 100), result);
    return { result };
  }),
);

const quizText = (qs) =>
  qs
    .map(
      (q, i) =>
        `**Q${i + 1}. ${q.question}**\n` +
        q.options
          .map((o, j) => `- ${String.fromCharCode(65 + j)}. ${o}`)
          .join("\n") +
        `\n✔ Answer: ${String.fromCharCode(65 + (Number(q.answer) || 0))}`,
    )
    .join("\n\n");

app.post(
  "/api/quiz",
  auth,
  route(async (req) => {
    const { topic, type = "MCQ", count = 5 } = req.body;
    if (!topic) throw new Error("Enter a topic or paste notes for the quiz.");
    const n = Math.min(parseInt(count) || 5, 15);
    const shape =
      type === "True/False"
        ? `each with options exactly ["True","False"]`
        : `each with exactly 4 options`;
    const raw = await ask(
      `Create ${n} ${type} quiz questions about the following topic/notes, ${shape}.
Return ONLY a JSON object like:
{"questions":[{"question":"...","options":["...","...","...","..."],"answer":0,"explanation":"..."}]}
"answer" is the zero-based index of the correct option.

TOPIC/NOTES:
${topic.slice(0, 15000)}`,
      { json: true },
    );
    const parsed = JSON.parse(raw.replace(/```json|```/g, "").trim());
    const questions = Array.isArray(parsed) ? parsed : parsed.questions;
    if (!questions?.length)
      throw new Error("Quiz generation failed, try again.");
    await addHistory(
      req.user.id,
      "Quiz",
      `${type} - ${topic.slice(0, 80)}`,
      quizText(questions),
    );
    return { questions };
  }),
);

app.post(
  "/api/explain",
  auth,
  route(async (req) => {
    const { concept } = req.body;
    if (!concept) throw new Error("Enter a concept to explain.");
    const result = await ask(
      `Explain "${concept}" in simple terms for a student. Start with a 2-3 sentence simple explanation, then write "Key Points:" followed by 3-5 short bullets (use "- " bullets). Add a one-line real-life example at the end.`,
    );
    await addHistory(req.user.id, "Concept", concept, result);
    return { result };
  }),
);

app.post(
  "/api/plan",
  auth,
  route(async (req) => {
    const { subject, days = 7 } = req.body;
    if (!subject) throw new Error("Enter a subject.");
    const result = await ask(
      `Create a ${days}-day study plan for "${subject}". Format strictly as one line per day: "Day 1: Topic - short activity". Last day should be revision/mock test. No extra text.`,
    );
    await addHistory(
      req.user.id,
      "Study Plan",
      `${subject} (${days} days)`,
      result,
    );
    return { result };
  }),
);

app.post(
  "/api/chat",
  auth,
  route(async (req) => {
    const { message, history: chatHist = [] } = req.body;
    if (!message) throw new Error("Type a question.");
    const messages = chatHist
      .slice(-10)
      .map((h) => ({ role: h.role, text: h.text }));
    messages.push({ role: "user", text: message });
    const reply = await generate(messages, {
      system:
        "You are StudyAI, a friendly academic tutor. Give clear, accurate, concise answers with examples when useful.",
    });
    await addHistory(req.user.id, "Chat", message, reply);
    return { reply };
  }),
);

/* ================= Start ================= */
const PORT = process.env.PORT || 3000;
connectDB()
  .then(() =>
    app.listen(PORT, () =>
      console.log(`StudyAI running at http://localhost:${PORT}`),
    ),
  )
  .catch((e) => {
    console.error("Startup failed:", e.message);
    process.exit(1);
  });

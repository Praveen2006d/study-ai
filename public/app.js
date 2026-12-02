const $ = (id) => document.getElementById(id);
let token =
  localStorage.getItem("studyai_token") ||
  sessionStorage.getItem("studyai_token") ||
  "";
let currentUser = null;
const chatHistory = [];

/* ---------------- helpers ---------------- */
async function api(url, body, method = "POST") {
  const opts = {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + token,
    },
  };
  if (body && method !== "GET") opts.body = JSON.stringify(body);
  const r = await fetch(url, opts);
  const data = await r.json().catch(() => ({}));
  if (r.status === 401 && token) {
    logoutLocal();
    throw new Error("Session expired. Please log in again.");
  }
  if (!r.ok) throw new Error(data.error || "Request failed");
  return data;
}
const esc = (s) =>
  String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function md(text) {
  const lines = esc(text)
    .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
    .split("\n");
  let html = "",
    inList = false;
  for (const l of lines) {
    const m = l.match(/^\s*[-*•]\s+(.*)/);
    if (m) {
      if (!inList) {
        html += "<ul>";
        inList = true;
      }
      html += `<li>${m[1]}</li>`;
    } else {
      if (inList) {
        html += "</ul>";
        inList = false;
      }
      if (l.trim()) html += `<div>${l}</div>`;
    }
  }
  return html + (inList ? "</ul>" : "");
}
function setBody(outId, html) {
  $(outId).querySelector(".body").innerHTML = html;
}
async function run(btn, outId, fn) {
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Thinking...";
  try {
    await fn();
  } catch (e) {
    setBody(outId, `<span class="err">⚠ ${esc(e.message)}</span>`);
  }
  btn.disabled = false;
  btn.textContent = old;
}

/* ---------------- views (sidebar navigation) ---------------- */
function showView(name) {
  document
    .querySelectorAll(".view")
    .forEach((v) => v.classList.remove("active"));
  $("view-" + name).classList.add("active");
  document
    .querySelectorAll("nav a[data-view]")
    .forEach((a) => a.classList.toggle("active", a.dataset.view === name));
  window.scrollTo(0, 0);
  if (name === "home") loadDashboard();
  if (name === "history") loadHistory();
  if (name === "settings") fillSettings();
}
document.querySelectorAll("[data-view]").forEach((el) =>
  el.addEventListener("click", (e) => {
    e.preventDefault();
    showView(el.dataset.view);
  }),
);

/* ---------------- login / register ---------------- */
let mode = "login";
function setMode(m) {
  mode = m;
  const login = m === "login";
  $("authTitle").textContent = login ? "Login" : "Sign Up";
  $("authSwitchText").textContent = login
    ? "Doesn't have an account yet?"
    : "Already have an account?";
  $("switchLink").textContent = login ? "Sign Up" : "Login";
  $("nameWrap").classList.toggle("hidden", login);
  $("authBtn").textContent = login ? "LOGIN" : "CREATE ACCOUNT";
  authMsg("");
}
function authMsg(text, info) {
  $("authErr").textContent = text;
  $("authErr").classList.toggle("info", !!info);
}
$("switchLink").onclick = (e) => {
  e.preventDefault();
  setMode(mode === "login" ? "register" : "login");
};
$("forgotLink").onclick = (e) => {
  e.preventDefault();
  authMsg(
    "Password reset is not available yet. Please create a new account.",
    true,
  );
};
$("googleBtn").onclick = () =>
  authMsg(
    "Google login is not set up yet. Please use email and password.",
    true,
  );
$("fbBtn").onclick = () =>
  authMsg(
    "Facebook login is not set up yet. Please use email and password.",
    true,
  );

function saveToken(t) {
  token = t;
  localStorage.removeItem("studyai_token");
  sessionStorage.removeItem("studyai_token");
  ($("rememberMe").checked ? localStorage : sessionStorage).setItem(
    "studyai_token",
    t,
  );
}

async function submitAuth() {
  authMsg("");
  const body = { email: $("authEmail").value, password: $("authPass").value };
  if (mode === "register") body.name = $("regName").value;
  $("authBtn").disabled = true;
  try {
    const data = await api(
      mode === "login" ? "/api/login" : "/api/register",
      body,
    );
    saveToken(data.token);
    enterApp(data.user);
  } catch (e) {
    authMsg("⚠ " + e.message);
  }
  $("authBtn").disabled = false;
}
$("authBtn").onclick = submitAuth;
["authEmail", "authPass", "regName"].forEach((id) =>
  $(id).addEventListener("keydown", (e) => {
    if (e.key === "Enter") submitAuth();
  }),
);

function enterApp(user) {
  currentUser = user;
  $("userName").textContent = user.name;
  $("authScreen").classList.add("hidden");
  $("appShell").classList.remove("hidden");
  showView("home");
}
function logoutLocal() {
  token = "";
  currentUser = null;
  localStorage.removeItem("studyai_token");
  sessionStorage.removeItem("studyai_token");
  setMenu(false);
  $("appShell").classList.add("hidden");
  $("authScreen").classList.remove("hidden");
  $("authPass").value = "";
  authMsg("");
  chatHistory.length = 0;
  $("chatBox").innerHTML =
    '<div class="msg bot"><span class="av">🤖</span><div class="bubble">Hi! Ask me any academic question.</div></div>';
}
async function logout() {
  try {
    await api("/api/logout", {});
  } catch {}
  logoutLocal();
}
$("logoutBtn").onclick = (e) => {
  e.preventDefault();
  logout();
};
$("logoutBtn2").onclick = logout;

/* ---------------- Google login ---------------- */
async function initGoogle() {
  try {
    const cfg = await (await fetch("/api/config")).json();
    if (!cfg.googleClientId) return; // not configured: keep the placeholder button
    let tries = 0;
    const wait = setInterval(() => {
      if (++tries > 50) return clearInterval(wait);
      if (!window.google || !google.accounts) return;
      clearInterval(wait);
      google.accounts.id.initialize({
        client_id: cfg.googleClientId,
        callback: async (resp) => {
          try {
            const data = await api("/api/google", {
              credential: resp.credential,
            });
            saveToken(data.token);
            enterApp(data.user);
          } catch (e) {
            authMsg("⚠ " + e.message);
          }
        },
      });
      $("googleWrap").innerHTML = "";
      google.accounts.id.renderButton($("googleWrap"), {
        theme: "outline",
        size: "large",
        width: 170,
        text: "signin_with",
      });
    }, 200);
  } catch {}
}

/* ---------------- Dashboard (Home) ---------------- */
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MINUTES = { Summary: 5, Quiz: 8, Concept: 3, "Study Plan": 4, Chat: 2 }; // estimated study minutes per activity
const dayKey = (d) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;

async function loadDashboard() {
  let hist = [],
    quiz = [];
  try {
    const [h, q] = await Promise.all([
      api("/api/history", null, "GET"),
      api("/api/quiz-results", null, "GET"),
    ]);
    hist = h.items;
    quiz = q.items;
  } catch {}
  renderDashboard(hist, quiz);
}

function renderDashboard(hist, quiz) {
  /* stat cards */
  $("stNotes").textContent = hist.filter((h) => h.type === "Summary").length;
  $("stQuiz").textContent = quiz.length;
  const totalCorrect = quiz.reduce((s, r) => s + r.correct, 0);
  const totalQs = quiz.reduce((s, r) => s + r.total, 0);
  $("stAvg").textContent =
    (totalQs ? Math.round((totalCorrect / totalQs) * 100) : 0) + "% avg";
  const mins = hist.reduce((s, h) => s + (MINUTES[h.type] || 0), 0);
  $("stHours").textContent = (mins / 60).toFixed(1);

  /* activity per day + streak */
  const counts = {};
  hist.forEach((h) => {
    const k = dayKey(new Date(h.time));
    counts[k] = (counts[k] || 0) + 1;
  });
  const active = new Set([
    ...Object.keys(counts),
    ...quiz.map((r) => dayKey(new Date(r.time))),
  ]);
  let streak = 0;
  const d = new Date();
  if (!active.has(dayKey(d))) d.setDate(d.getDate() - 1); // today not studied yet: streak continues from yesterday
  while (active.has(dayKey(d))) {
    streak++;
    d.setDate(d.getDate() - 1);
  }
  $("stStreak").textContent = streak + (streak === 1 ? " day" : " days");

  /* weekly chart (last 7 days) */
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const x = new Date();
    x.setDate(x.getDate() - i);
    days.push(x);
  }
  const vals = days.map((x) => counts[dayKey(x)] || 0);
  const max = Math.max(...vals, 1);
  $("weekChart").innerHTML = days
    .map(
      (x, i) =>
        `<div class="bar-col"><span class="bar-val">${vals[i] || ""}</span>` +
        `<div class="bar" style="height:${Math.max(3, Math.round((vals[i] / max) * 140))}px"></div>` +
        `<span class="bar-lab">${DAY_NAMES[x.getDay()]}</span></div>`,
    )
    .join("");

  /* upcoming tasks from the latest study plan */
  const box = $("taskList");
  const plan = hist.find((h) => h.type === "Study Plan"); // history is sorted newest first
  if (!plan) {
    box.innerHTML =
      '<div class="empty">No upcoming tasks. Create a study plan to get started.</div>';
    return;
  }
  const start = new Date(plan.time);
  start.setHours(0, 0, 0, 0);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const tasks = [];
  plan.output.split("\n").forEach((line) => {
    const m = line
      .replace(/\*\*/g, "")
      .match(/^\s*(?:[-*]\s*)?Day\s*(\d+)\s*[:\-–]\s*(.+)$/i);
    if (m) {
      const due = new Date(start);
      due.setDate(start.getDate() + Number(m[1]) - 1);
      tasks.push({ n: Number(m[1]), due, text: m[2].trim() });
    }
  });
  const upcoming = tasks
    .filter((t) => t.due >= today)
    .sort((a, b) => a.due - b.due)
    .slice(0, 5);
  if (!upcoming.length) {
    box.innerHTML = tasks.length
      ? '<div class="empty">🎉 Your study plan is complete. Create a new plan to continue.</div>'
      : '<div class="empty">No upcoming tasks. Create a study plan to get started.</div>';
    return;
  }
  const label = (due) => {
    const diff = Math.round((due - today) / 86400000);
    return diff === 0
      ? "Today"
      : diff === 1
        ? "Tomorrow"
        : due.toLocaleDateString("en-IN", { day: "numeric", month: "short" });
  };
  box.innerHTML = upcoming
    .map(
      (t) =>
        `<div class="task"><div class="task-date">${label(t.due)}</div>` +
        `<div class="task-title">${esc(t.text)}<small>Day ${t.n} · ${esc(plan.input)}</small></div></div>`,
    )
    .join("");
}

/* ---------------- 1. Notes summarization ---------------- */
$("fileInput").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  $("fileLabel").textContent = "Reading " + file.name + "...";
  const fd = new FormData();
  fd.append("file", file);
  try {
    const r = await fetch("/api/upload", {
      method: "POST",
      headers: { Authorization: "Bearer " + token },
      body: fd,
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error);
    $("notesText").value = data.text;
    $("fileLabel").textContent = "✔ " + file.name;
  } catch (err) {
    $("fileLabel").textContent = "⚠ " + err.message;
  }
});
$("summarizeBtn").onclick = (e) =>
  run(e.target, "summaryOut", async () => {
    const { result } = await api("/api/summarize", {
      text: $("notesText").value,
    });
    setBody("summaryOut", md(result));
  });
$("copyBtn").onclick = () =>
  navigator.clipboard.writeText(
    $("summaryOut").querySelector(".body").innerText,
  );

/* ---------------- 2. Quiz (scores feed the dashboard) ---------------- */
async function finishQuiz(box, correct, total) {
  const pct = Math.round((correct / total) * 100);
  const s = document.createElement("div");
  s.className = "score";
  s.textContent = `🎉 Score: ${correct}/${total} (${pct}%)`;
  box.appendChild(s);
  try {
    await api("/api/quiz-result", { correct, total });
  } catch {}
}

$("quizBtn").onclick = (e) =>
  run(e.target, "quizOut", async () => {
    const { questions } = await api("/api/quiz", {
      topic: $("quizTopic").value,
      type: $("quizType").value,
      count: $("quizCount").value,
    });
    const box = $("quizOut").querySelector(".body");
    box.innerHTML = "";
    let answered = 0,
      correct = 0;
    questions.forEach((q, i) => {
      const ans = Number(q.answer) || 0;
      const div = document.createElement("div");
      div.className = "q";
      div.innerHTML = `<b>Q${i + 1}. ${esc(q.question)}</b>`;
      let done = false;
      q.options.forEach((o, j) => {
        const opt = document.createElement("div");
        opt.className = "opt";
        opt.textContent = `${String.fromCharCode(65 + j)}. ${o}`;
        opt.onclick = () => {
          if (done) return;
          done = true;
          answered++;
          if (j === ans) correct++;
          opt.classList.add(j === ans ? "correct" : "wrong");
          const right = div.querySelectorAll(".opt")[ans];
          if (j !== ans && right) right.classList.add("correct");
          const ex = document.createElement("div");
          ex.className = "exp";
          ex.textContent = "💡 " + (q.explanation || "");
          div.appendChild(ex);
          if (answered === questions.length)
            finishQuiz(box, correct, questions.length);
        };
        div.appendChild(opt);
      });
      box.appendChild(div);
    });
  });

/* ---------------- 3. Concept ---------------- */
$("explainBtn").onclick = (e) =>
  run(e.target, "explainOut", async () => {
    const { result } = await api("/api/explain", {
      concept: $("conceptInput").value,
    });
    setBody("explainOut", md(result));
  });

/* ---------------- 4. Study plan ---------------- */
$("planBtn").onclick = (e) =>
  run(e.target, "planOut", async () => {
    const { result } = await api("/api/plan", {
      subject: $("planSubject").value,
      days: $("planDays").value,
    });
    setBody("planOut", md(result));
  });

/* ---------------- 5. Chat ---------------- */
function addMsg(role, text) {
  const d = document.createElement("div");
  d.className = "msg " + (role === "user" ? "user" : "bot");
  d.innerHTML =
    role === "user"
      ? `<div class="bubble">${esc(text)}</div><span class="av">🧑</span>`
      : `<span class="av">🤖</span><div class="bubble">${md(text)}</div>`;
  $("chatBox").appendChild(d);
  $("chatBox").scrollTop = 1e6;
  return d;
}
async function sendChat() {
  const msg = $("chatInput").value.trim();
  if (!msg) return;
  $("chatInput").value = "";
  addMsg("user", msg);
  const wait = addMsg("bot", "Thinking...");
  try {
    const { reply } = await api("/api/chat", {
      message: msg,
      history: chatHistory,
    });
    chatHistory.push(
      { role: "user", text: msg },
      { role: "model", text: reply },
    );
    wait.querySelector(".bubble").innerHTML = md(reply);
  } catch (e) {
    wait.querySelector(".bubble").innerHTML =
      `<span class="err">⚠ ${esc(e.message)}</span>`;
  }
  $("chatBox").scrollTop = 1e6;
}
$("chatBtn").onclick = sendChat;
$("chatInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") sendChat();
});

/* ---------------- History (saved per user in the database) ---------------- */
let allHistory = [];
async function loadHistory() {
  $("histList").innerHTML = "<p>Loading...</p>";
  try {
    const { items } = await api("/api/history", null, "GET");
    allHistory = items;
    renderHistory();
  } catch (e) {
    $("histList").innerHTML = `<span class="err">⚠ ${esc(e.message)}</span>`;
  }
}
function renderHistory() {
  const f = $("histFilter").value;
  const list = allHistory.filter((h) => !f || h.type === f);
  $("histList").innerHTML = list.length
    ? list
        .map(
          (h) => `<details class="h-item">
        <summary><span class="badge">${esc(h.type)}</span>${esc(h.input)}<small>${new Date(h.time).toLocaleString()}</small></summary>
        <div class="h-out">${md(h.output)}</div></details>`,
        )
        .join("")
    : "<p>No activity yet. Try a feature and it will appear here.</p>";
}
$("histFilter").onchange = renderHistory;

/* ---------------- Settings ---------------- */
function fillSettings() {
  $("setName").textContent = currentUser.name;
  $("setEmail").textContent = currentUser.email;
  $("setSince").textContent = new Date(
    currentUser.created,
  ).toLocaleDateString();
  $("setMsg").textContent = "";
}
$("clearHistBtn").onclick = async () => {
  if (!confirm("Delete all your saved history and dashboard stats?")) return;
  try {
    await api("/api/history", null, "DELETE");
    $("setMsg").textContent = "✔ History cleared.";
  } catch (e) {
    $("setMsg").textContent = "⚠ " + e.message;
  }
};

/* ---------------- Mobile menu ---------------- */
function setMenu(open) {
  document.body.classList.toggle("menu-open", open);
}
$("menuBtn").onclick = () =>
  setMenu(!document.body.classList.contains("menu-open"));
$("overlay").onclick = () => setMenu(false);
document
  .querySelectorAll(".sidebar a")
  .forEach((a) => a.addEventListener("click", () => setMenu(false)));

/* ---------------- Start ---------------- */
(async function init() {
  initGoogle();
  if (token) {
    try {
      const { user } = await api("/api/me", null, "GET");
      enterApp(user);
      return;
    } catch {
      logoutLocal();
    }
  }
  $("authScreen").classList.remove("hidden");
})();

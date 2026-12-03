const { esc, shuffle, PLACEHOLDER } = EH;
const $ = (id) => document.getElementById(id);

let currentUid = null;
let allWords = [];
let selectedFolderPaths = new Set();
let expandedFolderPaths = new Set();
let scopeAll = true;
let currentWord = null;
let currentQuestion = null;
let answerLocked = false;
let state = null;
let fallbackShown = false;

const setup = $("exam-setup");
const round = $("exam-round");
const result = $("exam-result");
const tree = $("exam-folder-tree");
const scopeSummary = $("exam-scope-summary");
const startButton = $("exam-start");
const countSelect = $("exam-count");
const levelSelect = $("exam-level");
const statusBox = $("exam-status");
const questionBox = $("exam-question");
const feedbackBox = $("exam-feedback");
const actionsBox = $("exam-actions");

EH.requireUser((user) => {
  currentUid = user.uid;
  EH.cache.getWords(user.uid)
    .then((words) => {
      allWords = words.filter((word) => word.en && word.en !== PLACEHOLDER && word.ch).map((word) => ({ ...word }));
      renderTree();
      if (!allWords.length) showSetupMessage("單字庫目前沒有可考的單字，請先新增單字或匯入題庫。", true);
    })
    .catch((error) => showSetupMessage(`資料載入失敗：${error.message}`, true));
  Promise.allSettled([EH.srs.load(user.uid), EH.daily.load(user.uid)]).then((results) => {
    if (results.some((item) => item.status === "rejected")) {
      const message = "學習進度同步暫時失敗，但仍可繼續本次測驗。";
      if (allWords.length) showSetupMessage(message, false); else EH.toast(message, "info", 3200);
    }
  });
});

function showSetupMessage(message, isError = false) {
  const box = $("exam-setup-message");
  box.textContent = message;
  box.className = `msg ${isError ? "error" : "success"}`;
}

function inFolder(folder, selected) {
  return folder === selected || String(folder || "").startsWith(`${selected}/`);
}

function makeFolderTree() {
  const map = new Map();
  const roots = [];
  allWords.forEach((word) => {
    const parts = String(word.folder || "未分類").split("/").filter(Boolean);
    let parent = null;
    let path = "";
    parts.forEach((name) => {
      path = path ? `${path}/${name}` : name;
      let node = map.get(path);
      if (!node) {
        node = { path, name, children: [], wordCount: 0 };
        map.set(path, node);
        if (parent) parent.children.push(node); else roots.push(node);
      }
      node.wordCount++;
      parent = node;
    });
  });
  const sortNodes = (nodes) => {
    nodes.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    nodes.forEach((node) => sortNodes(node.children));
  };
  sortNodes(roots);
  return roots;
}

function updateSummary() {
  if (scopeAll) {
    scopeSummary.textContent = "全部資料夾（綜合模擬）";
    return;
  }
  const selected = Array.from(selectedFolderPaths).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  scopeSummary.textContent = selected.length
    ? `已選 ${selected.length} 個資料夾：${selected.slice(0, 3).join("、")}${selected.length > 3 ? `…等 ${selected.length} 個` : ""}`
    : "尚未選擇資料夾";
}

function renderTree() {
  const roots = makeFolderTree();
  if (!roots.length) {
    tree.innerHTML = '<p class="muted" style="padding:10px 4px;">目前沒有可考的資料夾。</p>';
    updateSummary();
    return;
  }
  let html = "";
  const draw = (node, depth) => {
    const hasChildren = node.children.length > 0;
    const expanded = expandedFolderPaths.has(node.path);
    const checked = !scopeAll && selectedFolderPaths.has(node.path);
    html += `<div class="quiz-folder-node" role="treeitem" style="--folder-depth:${depth};">
      <input type="checkbox" class="quiz-folder-check" data-folder-path="${esc(node.path)}" ${checked ? "checked" : ""} aria-label="選擇 ${esc(node.path)}">
      ${hasChildren ? `<button type="button" class="quiz-folder-toggle" data-toggle="${esc(node.path)}" aria-expanded="${expanded}">${expanded ? "▾" : "▸"}</button>` : '<span class="quiz-folder-toggle-spacer"></span>'}
      <span class="quiz-folder-icon">${hasChildren ? "📁" : "📄"}</span>
      <span class="quiz-folder-name">${esc(node.name)}</span>
      <span class="quiz-folder-count">${node.wordCount} 個單字</span>
    </div>`;
    if (hasChildren && expanded) node.children.forEach((child) => draw(child, depth + 1));
  };
  roots.forEach((root) => draw(root, 0));
  tree.innerHTML = html;
  tree.querySelectorAll("[data-toggle]").forEach((button) => button.addEventListener("click", () => {
    const path = button.dataset.toggle;
    if (expandedFolderPaths.has(path)) expandedFolderPaths.delete(path); else expandedFolderPaths.add(path);
    renderTree();
  }));
  tree.querySelectorAll(".quiz-folder-check").forEach((checkbox) => checkbox.addEventListener("change", () => {
    scopeAll = false;
    if (checkbox.checked) selectedFolderPaths.add(checkbox.dataset.folderPath); else selectedFolderPaths.delete(checkbox.dataset.folderPath);
    updateSummary();
  }));
  updateSummary();
}

function filteredWords() {
  const source = scopeAll ? allWords : allWords.filter((word) => Array.from(selectedFolderPaths).some((path) => inFolder(word.folder, path)));
  const seen = new Set();
  return source.filter((word) => {
    const key = String(word.en || "").trim().toLowerCase().replace(/\s+/g, " ");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

$("exam-scope-all").addEventListener("click", () => {
  scopeAll = true;
  selectedFolderPaths.clear();
  renderTree();
});
$("exam-scope-clear").addEventListener("click", () => {
  scopeAll = false;
  selectedFolderPaths.clear();
  renderTree();
});
startButton.addEventListener("click", () => startRound());

function hudHtml() {
  const total = state.queue.length;
  const done = state.results.length;
  const correct = state.results.filter((item) => item.correct).length;
  return `<div class="progress"><span style="width:${Math.round((done / total) * 100)}%"></span></div>
    <div class="hud"><span>第 ${Math.min(state.index + 1, total)} / ${total} 題</span><span>✅ ${correct}</span><span>🎯 今日 ${EH.daily.count()}/${EH.daily.goal()}</span></div>`;
}

async function startRound(words = null) {
  const pool = words || filteredWords();
  if (!pool.length) {
    showSetupMessage(scopeAll ? "單字庫目前沒有可考的單字。" : "請至少勾選一個有單字的資料夾。", true);
    return;
  }
  const count = Number(countSelect.value) || pool.length;
  state = { queue: shuffle(pool).slice(0, count), index: 0, results: [], wrong: [] };
  fallbackShown = false;
  setup.classList.add("hidden");
  result.classList.add("hidden");
  round.classList.remove("hidden");
  await loadQuestion();
}

async function loadQuestion() {
  if (state.index >= state.queue.length) {
    showResult();
    return;
  }
  answerLocked = false;
  currentWord = state.queue[state.index];
  currentQuestion = null;
  round.querySelector("#exam-hud").innerHTML = hudHtml();
  statusBox.className = "exam-status is-loading";
  statusBox.textContent = "🤖 AI 正在依這個單字造句…";
  questionBox.innerHTML = '<div class="exam-loading"><span class="exam-spinner"></span><b>正在準備本題</b><small>如果 AI 暫時忙碌，會自動改用離線題目，不會中斷測驗。</small></div>';
  feedbackBox.innerHTML = "";
  actionsBox.innerHTML = "";

  try {
    const response = await fetch("/api/generate-sentence", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ word: { en: currentWord.en, ch: currentWord.ch, pos: currentWord.pos }, level: levelSelect.value }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok || !data.question) throw new Error(data.error || "ai_unavailable");
    currentQuestion = { ...data.question, source: data.question.mode === "offline" ? "offline" : "ai" };
  } catch (error) {
    currentQuestion = offlineQuestion(currentWord);
    if (!fallbackShown) {
      fallbackShown = true;
      EH.toast("AI 暫時無法連線，已切換離線備援題目", "info", 3200);
    }
  }
  renderQuestion();
}

function offlineQuestion(word) {
  const target = word.en.trim();
  const pos = String(word.pos || "").toLowerCase();
  const meaning = String(word.ch || "").toLowerCase();
  const key = target.toLowerCase();
  const curated = {
    transportation: ["The city expanded public __ so residents could travel more easily.", "Taking public __ is often cheaper than driving to work."],
    vehicle: ["A bicycle is a simple __ that many students use to get to school."],
    protect: ["Wearing a helmet can __ your head during an accident."],
    prevent: ["Washing your hands can help __ the spread of germs."],
    improve: ["The new study plan helped Mia __ her English before the exam."],
    borrow: ["Can I __ your dictionary? I will return it after class."],
    repair: ["The mechanic will __ my bicycle before I ride it again."],
    invite: ["We decided to __ our new neighbor to dinner on Friday."],
    promise: ["Tom made a __ to call his grandmother every Sunday."],
    solution: ["After discussing the problem, the team finally found a __."],
    decision: ["After comparing both choices, Lily made a careful __."],
    environment: ["Recycling paper is one way to protect the __."],
    ancient: ["The visitors were amazed by the __ temple built thousands of years ago."],
    delicious: ["The soup smelled wonderful and tasted __."],
    unless: ["You will miss the bus __ you leave home now."],
    although: ["The children continued playing outside __ it was raining."],
    suddenly: ["The lights went out __, so everyone became quiet."],
    fortunately: ["Nobody was hurt __ when the tree fell."],
  };
  let templates = curated[key];
  if (!templates && /交通工具|運輸|交通/.test(meaning)) templates = ["The city expanded public __ so residents could travel more easily.", "Taking public __ is often cheaper than driving to work."];
  if (!templates && /保護|防止|避免/.test(meaning)) templates = ["Wearing a helmet can __ people from serious head injuries."];
  if (!templates && /改善|進步|提高/.test(meaning)) templates = ["Regular practice helped the students __ their reading skills."];
  if (!templates && /邀請/.test(meaning)) templates = ["We decided to __ our new neighbor to dinner on Friday."];
  if (!templates && /借(入|用)/.test(meaning)) templates = ["Can I __ your dictionary? I will return it after class."];
  if (!templates && /動詞|行為/.test(pos)) templates = ["The coach asked the players to __ carefully before the important game.", "Please remember to __ the instructions before you begin."];
  if (!templates && /形容詞/.test(pos)) templates = ["The students were __ when they heard the surprising news.", "Everyone agreed that the plan was __ and worth trying."];
  if (!templates && /副詞/.test(pos)) templates = ["The student answered the difficult question __ after thinking carefully.", "The runner moved __ to reach the finish line first."];
  if (!templates && /介系詞/.test(pos)) templates = ["The cat hid __ the table when it heard the loud noise.", "We walked __ the bridge to reach the other side of the river."];
  if (!templates) templates = ["The doctor explained that __ is important for staying healthy.", "Because of __, the school changed its plans for the afternoon.", "The guide gave us an example of __ during the museum tour."];
  const storageKey = `eh-exam-offline-${key}`;
  let variant = 0;
  try {
    variant = Number(localStorage.getItem(storageKey) || 0) % templates.length;
    localStorage.setItem(storageKey, String(variant + 1));
  } catch {}
  const sentence = templates[variant].replace(/__/g, target);
  return { sentence, translation: `請根據句子的語意與搭配，填入單字「${target}」。`, explanation: "這題提供了動作、原因、結果或固定搭配等語意線索；請不要只靠詞性猜答案。", source: "offline" };
}

function splitTarget(sentence, target) {
  const escaped = String(target).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?<![A-Za-z])${escaped}(?![A-Za-z])`, "i").exec(sentence);
  if (!match) return { head: sentence, tail: "" };
  const index = match.index;
  return { head: sentence.slice(0, index), tail: sentence.slice(index + target.length) };
}

function renderQuestion() {
  const parts = splitTarget(currentQuestion.sentence, currentWord.en.trim());
  const target = currentWord.en.trim();
  const letters = Array.from(target);
  const firstLetter = letters[0] || "";
  const lastLetter = letters.length > 1 ? letters[letters.length - 1] : firstLetter;
  const hiddenCount = Math.max(3, letters.length - 2);
  const answerHint = `${firstLetter}${"＿".repeat(hiddenCount)}${lastLetter}`;
  const sourceLabel = currentQuestion.source === "ai" ? "🤖 AI 題目" : "📦 離線備援題目";
  statusBox.className = `exam-status ${currentQuestion.source === "ai" ? "is-ai" : "is-offline"}`;
  statusBox.innerHTML = `${sourceLabel}<span>提示：答案是你單字庫中的其中一個字</span>`;
  questionBox.innerHTML = `<div class="exam-context" aria-label="句首與句尾提示"><span>${esc(parts.head)}</span><span class="exam-blank" aria-label="答案字首與字尾提示">${esc(answerHint)}</span><span>${esc(parts.tail)}</span></div>
    <div class="exam-answer-row"><input id="exam-answer" class="fill-input" type="text" placeholder="輸入英文單字…" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false"><button id="exam-submit" type="button" class="btn btn-primary">送出答案</button></div>
    <div id="exam-hint" class="exam-hint" aria-live="polite"></div>`;
  actionsBox.innerHTML = '<button type="button" id="exam-hint-btn" class="btn btn-ghost btn-sm">💡 看第一個字母</button>';
  const input = $("exam-answer");
  input.focus();
  $("exam-submit").addEventListener("click", submitAnswer);
  $("exam-hint-btn").addEventListener("click", () => {
    $("exam-hint").textContent = `第一個字母：${currentWord.en.trim().charAt(0).toUpperCase()}　字數：${currentWord.en.trim().length}`;
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") submitAnswer();
  });
}

function normalizeAnswer(value) {
  return String(value || "").trim().toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, " ");
}

function submitAnswer() {
  if (answerLocked) return;
  const input = $("exam-answer");
  const answer = normalizeAnswer(input?.value);
  if (!answer) {
    EH.toast("請先輸入答案", "info", 1400);
    return;
  }
  answerLocked = true;
  const correct = answer === normalizeAnswer(currentWord.en);
  state.results.push({ word: currentWord, answer, correct, question: currentQuestion });
  if (!correct) state.wrong.push({ word: currentWord, answer, question: currentQuestion });
  if (!currentWord.kind || currentWord.kind === "word") EH.srs.record(currentWord, correct);
  const daily = EH.daily.add(1);
  if (daily.reached) EH.toast(`🎉 達成今日目標（${EH.daily.goal()} 題）！`, "success", 3000);
  EH.flushProgress();

  const answerText = esc(currentWord.en);
  feedbackBox.innerHTML = `<div class="exam-answer-result ${correct ? "is-correct" : "is-wrong"}">
    <b>${correct ? "✅ 答對了！" : "❌ 再想一下"}</b>
    <div>你的答案：<strong>${esc(answer)}</strong></div>
    <div>正確答案：<strong>${answerText}</strong></div>
    <p>${esc(currentQuestion.translation)}</p>
    <small>${esc(currentQuestion.explanation)}</small>
  </div>`;
  questionBox.querySelector("input").disabled = true;
  questionBox.querySelector("button").disabled = true;
  actionsBox.innerHTML = `<button type="button" id="exam-next" class="btn btn-primary">${state.index + 1 >= state.queue.length ? "查看成績" : "下一題 ➡️"}</button>`;
  $("exam-next").focus();
  $("exam-next").addEventListener("click", () => { state.index++; loadQuestion(); });
}

function showResult() {
  round.classList.add("hidden");
  result.classList.remove("hidden");
  const total = state.results.length;
  const correct = state.results.filter((item) => item.correct).length;
  const score = total ? Math.round((correct / total) * 100) : 0;
  const emoji = score >= 90 ? "🏆" : score >= 60 ? "👍" : "💪";
  const wrongHtml = state.wrong.length ? `<div class="wrong-box"><b style="color:var(--danger);">📋 錯題重點</b>${state.wrong.map((item, index) => `<div class="wrong-item"><b>${index + 1}. ${esc(item.word.en)}</b> <span class="muted">${esc(item.word.ch)}</span><br><span>你的答案：${esc(item.answer || "（未作答）")}</span></div>`).join("")}</div>` : '<p class="exam-perfect">全部答對，這份模擬考完成得很漂亮！</p>';
  result.innerHTML = `<div class="result-card"><div class="exam-result-emoji">${emoji}</div><div class="score-big">${score}<span> 分</span></div><p class="muted">段考模擬完成・答對 ${correct} / ${total} 題</p><div class="result-actions">${state.wrong.length ? `<button type="button" id="exam-retry-wrong" class="btn btn-primary">🎯 只重考錯題（${state.wrong.length}）</button>` : ""}<button type="button" id="exam-new-round" class="btn btn-secondary">🔄 再出一份新題</button><a class="btn btn-ghost" href="quiz.html?v=4500">前往一般測驗</a></div>${wrongHtml}</div>`;
  if (state.wrong.length) $("exam-retry-wrong").addEventListener("click", () => {
    const retryWords = state.wrong.map((item) => item.word);
    startRound(retryWords);
  });
  $("exam-new-round").addEventListener("click", resetToSetup);
}

function resetToSetup() {
  result.classList.add("hidden");
  round.classList.add("hidden");
  setup.classList.remove("hidden");
  showSetupMessage("可以調整題數或範圍，再開始下一輪。", false);
  window.scrollTo({ top: 0, behavior: "smooth" });
}

// Drives the office and Brain pages of one checkout in headless Chrome, against its real server and synthetic transcripts.
// usage: node probe.cjs <checkout> <label> <out.json>
const fs = require("fs"), os = require("os"), path = require("path"), { spawn, execFileSync } = require("child_process");
const puppeteer = require("puppeteer-core");
const [checkout, label, outFile] = process.argv.slice(2);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "office-")), ws = path.join(root, "shop"), claude = path.join(root, "claude");
const env = { ...process.env, PYTHONPATH: path.join(checkout, "src"), AISET_CLAUDE_HOME: claude, HOME: root, PYTHONUTF8: "1" };
for (const [f, t] of Object.entries({ "api/pyproject.toml": '[project]\nname = "api"\ndependencies = ["fastapi"]\n', "api/main.py": "def main():\n    return 1\n",
  "web/package.json": '{"name": "web", "dependencies": {"react": "18"}}', "web/index.js": "export const a = 1;\n" })) {
  fs.mkdirSync(path.dirname(path.join(ws, f)), { recursive: true }); fs.writeFileSync(path.join(ws, f), t);
}
for (const r of ["api", "web"]) execFileSync("git", ["init", "-q", path.join(ws, r)]);
execFileSync("python", ["-m", "aiset.init_team", ws, "--team", "shop", "--no-launcher", "--no-nudge"], { env, stdio: "inherit" });
const roster = JSON.parse(fs.readFileSync(path.join(ws, ".claude/team/roster.json"), "utf8"));
const eng = roster.members.filter(m => (m.repos || []).length).map(m => m.id);
console.log("roster", roster.members.map(m => m.id).join(), "engineers", eng.join());
const [A, B] = eng;

// ---- transcripts
const proj = path.join(claude, "projects", ws.replace(/[^A-Za-z0-9]/g, "-"));
const iso = (ago = 0) => new Date(Date.now() - ago * 1000).toISOString();
let n = 0;
const usage = { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 50 };
const user = (text, ago) => ({ type: "user", timestamp: iso(ago), message: { content: [{ type: "text", text }] } });
const say = (text, ago) => ({ type: "assistant", timestamp: iso(ago), message: { id: "m" + ++n, model: "claude-opus-5-5", usage, content: [{ type: "text", text }] } });
const tool = (id, name, input, ago) => ({ type: "assistant", timestamp: iso(ago), message: { id: "m" + ++n, model: "claude-opus-5-5", usage, content: [{ type: "tool_use", id, name, input }] } });
const result = (id, ago) => ({ type: "user", timestamp: iso(ago), message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
const write = (f, lines, ago = 0) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, lines.map(l => JSON.stringify(l) + "\n").join("")); const t = Date.now() / 1000 - ago; fs.utimesSync(f, t, t); };
const append = (f, ...lines) => fs.appendFileSync(f, lines.map(l => JSON.stringify(l) + "\n").join(""));
const file = s => path.join(proj, s + ".jsonl"), sub = s => path.join(proj, "pm-session/subagents", s + ".jsonl");
const agent = (name, type, desc, lines, ago) => { write(sub(name), lines, ago); fs.writeFileSync(sub(name).slice(0, -6) + ".meta.json", JSON.stringify({ agentType: type, description: desc, toolUseId: "call-" + name })); };
const main = path.join(ws, "api/main.py");
const ALPHA = "ALPHA-REPORT the api change is finished and covered by tests", BRAVO = "BRAVO-REPORT the web change is finished", ASSIGN = "RUNNING-ASSIGNMENT rename the function and keep callers working";
write(file("pm-session"), [{ type: "agent-setting", agentSetting: "pm" }, user("Please ship the order page", 900),
  ...[["a1", A, "First api job"], ["a2", A, "Second api job"], ["b1", B, "Web job"], ["b2", B, "Running web job"]].map(([k, who, d]) => tool("call-" + k, "Agent", { subagent_type: who, description: d, prompt: d }, 800)),
  ...["a1", "a2", "b1"].map(k => result("call-" + k, 300))], 290);
agent("a1", A, "First api job", [user("ALPHA-OLD assignment", 700), tool("r1", "Read", { file_path: main }, 690), result("r1", 689), say("ALPHA-OLD-REPORT done", 680)], 680);
agent("a2", A, "Second api job", [user("ALPHA assignment", 400), tool("r2", "Edit", { file_path: main }, 390), result("r2", 389), say(ALPHA, 300)], 300);
agent("b1", B, "Web job", [user("BRAVO assignment", 400), tool("r3", "Read", { file_path: path.join(ws, "web/index.js") }, 390), result("r3", 389), say(BRAVO, 280)], 280);
write(file("lead-one"), [user("Lead one question", 500), say("Lead one answer", 490)], 490);
write(file("lead-two"), [user("Lead two question", 400), say("Lead two answer", 390)], 390);

(async () => {
  const server = spawn("python", ["-m", "aiset.cli", "--workspace", ws, "--port", "8799", "--no-browser"], { env, stdio: "inherit" });
  const url = "http://127.0.0.1:8799";
  for (let i = 0; ; i++) { try { if ((await fetch(url + "/api/state")).ok) break; } catch {} if (i > 60) throw new Error("server did not start"); await sleep(500); }
  const st = await (await fetch(url + "/api/state")).json();
  console.log("members", st.members.map(m => `${m.id}:${m.instances.length}`).join(), "sessions", st.sessions.length, "tasks", st.tasks.length, "pmTasks", st.pmTasks.length, "feed", st.feed.length);
  const browser = await puppeteer.launch({ executablePath: process.env.CHROME || "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox", "--window-size=1600,1000"], defaultViewport: { width: 1600, height: 1000 } });
  const results = [];
  const check = async (name, f) => { let r; try { const [ok, detail] = await f(); r = { name, ok: !!ok, detail }; } catch (e) { r = { name, ok: false, detail: "ERROR " + e.message }; } results.push(r); console.log(`${label} ${r.ok ? "PASS" : "FAIL"} ${name} :: ${JSON.stringify(r.detail)}`); };
  const open = async (hash = "", route) => { const p = await browser.newPage(); p.on("pageerror", e => console.log(label, "pageerror", e.message)); if (route) await route(p); await p.goto(url + "/" + hash, { waitUntil: "load" }); await p.waitForFunction(() => document.querySelector("#n-board").textContent !== "0" || document.querySelector(".tcard")); await sleep(400); return p; };
  const drawer = (p, text) => p.waitForFunction(t => document.querySelector("#d-body").textContent.includes(t), { timeout: 8000 }, text);
  const select = (p, text) => p.evaluate(t => { const box = [...document.querySelectorAll("#d-body .box.pre")].find(b => b.textContent.includes(t)); const r = document.createRange(); r.selectNodeContents(box); const s = getSelection(); s.removeAllRanges(); s.addRange(r); return s.toString(); }, text);
  const selection = p => p.evaluate(() => getSelection().toString());
  const mid = async h => { await h.evaluate(e => e.scrollIntoView({ block: "center" })); const b = await h.boundingBox(); return [b.x + Math.min(b.width / 2, 60), b.y + b.height / 2]; };
  const straddle = async (p, h, ms = 2500) => { await p.mouse.move(...await mid(h)); await p.mouse.down(); await sleep(ms); await p.mouse.up(); await sleep(700); };
  const find = async (p, sel, text) => (await p.evaluateHandle((s, t) => [...document.querySelectorAll(s)].find(e => e.textContent.includes(t)), sel, text)).asElement();

  await check("selected Report text survives 5 s", async () => { const p = await open(`#open=${A}`); await drawer(p, ALPHA); const a = await select(p, ALPHA); await sleep(5000); const b = await selection(p); await p.close(); return [a && a === b, { before: a.slice(0, 30), after: b.slice(0, 30) }]; });
  for (const sel of ["#d-body .inst button", "#d-head .x"])
    await check(`focus stays on ${sel} for 5 s`, async () => { const p = await open(`#open=${A}`); await drawer(p, ALPHA);
      for (let i = 0; i < 80 && !await p.evaluate(s => document.activeElement?.matches(s), sel); i++) await p.keyboard.press("Tab");
      const a = await p.evaluate(s => document.activeElement?.matches(s), sel); await sleep(5000); const b = await p.evaluate(() => document.activeElement.tagName + "." + document.activeElement.className); await p.close(); return [a && b.startsWith("BUTTON"), { reached: a, after: b }]; });
  await check("no element or text is written for 5 s while nothing changes, except ages", async () => { const p = await open(`#open=${A}`); await drawer(p, ALPHA); await sleep(1700);
    const w = await p.evaluate(async () => { const seen = {}; const o = new MutationObserver(ms => ms.forEach(m => { const el = m.target.nodeType === 1 ? m.target : m.target.parentElement; if (m.type !== "attributes" && /^\d+[smhd]( \d+m)? ago$|^\d+[smhd]$/.test(el?.textContent.trim())) return; const k = m.type + " " + (el ? (el.id ? "#" + el.id : el.tagName + "." + (el.getAttribute("class") || "")) : "detached"); seen[k] = (seen[k] || 0) + 1; }));
      o.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true }); await new Promise(r => setTimeout(r, 5000)); o.disconnect(); return seen; });
    await p.close(); return [!Object.keys(w).length, w]; });
  await check("ages keep counting while nothing changes", async () => { const p = await open(`#open=${A}`); await drawer(p, "Last activity"); const read = () => p.evaluate(() => [document.querySelector("#p-board").textContent, document.querySelector("#d-body").textContent].map(t => (t.match(/\d+[smh] ago/g) || []).join()));
    agent("tick", "Explore", "Fresh helper", [user("look around", 2), say("found it", 1)], 0); await sleep(2500); const h = await find(p, ".iso-plate, .desk", "Scout"); await h.evaluate(e => e.click()); await drawer(p, "found it"); const a = await read(); await sleep(4000); const b = await read(); await p.close(); return [/\d+s ago/.test(a[1]) && a[1] !== b[1], { before: a, after: b }]; });
  await check("click on a task card fires when held for 2.5 s", async () => { const p = await open(); await straddle(p, await find(p, ".tcard", "Second api job")); const t = await p.evaluate(() => document.querySelector("#drawer").classList.contains("open") && document.querySelector("#d-body").textContent); await p.close(); return [t && t.includes(ALPHA), String(t).slice(0, 60)]; });
  await check("click on a feed line fires when held for 2.5 s", async () => { const p = await open("#tab=feed"); await straddle(p, await find(p, ".feed-item", "BRAVO-REPORT")); const t = await p.evaluate(() => document.querySelector("#drawer").classList.contains("open") && document.querySelector("#d-body").textContent); await p.close(); return [t && t.includes(BRAVO), String(t).slice(0, 60)]; });
  await check("click on a session plate fires when held for 2.5 s", async () => { const p = await open(); const h = (await p.evaluateHandle(() => [...document.querySelectorAll(".iso-plate.mini")].find(e => e.dataset.key.includes("lead-one")))).asElement(); await straddle(p, h); const t = await p.evaluate(() => document.querySelector("#drawer").classList.contains("open") && document.querySelector("#d-body").textContent); await p.close(); return [t && t.includes("Lead one answer"), String(t).slice(0, 60)]; });
  await check("slow answer for the first agent does not replace the second", async () => { const p = await open("", async p => { await p.setRequestInterception(true); p.on("request", async r => { if (r.url().includes("/api/detail") && decodeURIComponent(r.url()).includes("a2.jsonl")) await sleep(1100); r.continue().catch(() => {}); }); });
    const plate = id => p.evaluate(i => document.querySelector(`.iso-plate[data-key="${i}"]`).click(), id); await plate(A); await sleep(100); await plate(B); const seen = new Set(); for (let i = 0; i < 24; i++) { await sleep(50 * 2); seen.add(await p.evaluate(() => (document.querySelector("#d-body").textContent.match(/ALPHA|BRAVO|RUNNING/) || [""])[0])); } await p.close(); return [!seen.has("ALPHA") && seen.has("BRAVO"), [...seen]]; });
  await check("the floor is kept when two sessions swap order", async () => { const p = await open(); await p.evaluate(() => { window.__desk = document.querySelector("#iso-svg .iso-desk"); }); const order = async () => (await (await fetch(url + "/api/state")).json()).sessions.map(s => s.title); const a = await order(); append(file("lead-one"), user("Lead one again", 0), say("Lead one second answer", 0)); await sleep(2600); const b = await order(); const kept = await p.evaluate(() => window.__desk.isConnected); await p.close(); return [kept && a.join() !== b.join(), { before: a, after: b, kept }]; });
  agent("b2", B, "Running web job", [user(ASSIGN, 5), tool("w1", "Read", { file_path: main }, 4)], 0);
  await check("selected Assignment text survives while the agent keeps working", async () => { const p = await open(`#open=${B}`); await drawer(p, ASSIGN); const a = await select(p, ASSIGN); for (let i = 0; i < 4; i++) { append(sub("b2"), result(i ? "x" + (i - 1) : "w1", 0), tool("x" + i, "Grep", { pattern: "step-" + i }, 0)); await sleep(1300); } await sleep(1700); const b = await selection(p), shown = await p.evaluate(() => document.querySelector("#d-body").textContent.includes("step-3")); await p.close(); return [a && a === b && shown, { after: b.slice(0, 30), newActivityShown: shown }]; });
  await check("click on a feed line fires although a new line arrives meanwhile", async () => { const p = await open("#tab=feed"); const h = await find(p, ".feed-item", "ALPHA-REPORT"); await p.mouse.move(...await mid(h)); const at = await h.evaluate(e => e.getBoundingClientRect().top); await p.mouse.down(); append(sub("b2"), result("x3", 0), tool("x9", "Glob", { pattern: "late-line" }, 0)); await sleep(2500); const to = await h.evaluate(e => e.isConnected && e.getBoundingClientRect().top); await p.mouse.up(); const shown = await p.evaluate(() => document.querySelector("#p-feed").textContent.includes("late-line")); await p.close(); return [to !== false && shown, { nodeKept: to !== false, movedBy: to === false ? null : Math.round(to - at), newLineShown: shown }]; });
  await check("a hidden tab stops polling and catches up when shown", async () => { const p = await open(); let calls = 0; p.on("request", r => { if (r.url().includes("/api/state")) calls++; }); const other = await browser.newPage(); await other.bringToFront(); await sleep(500); const vis = await p.evaluate(() => document.visibilityState); calls = 0; await sleep(5000); const hidden = calls; await p.bringToFront(); await sleep(600); const back = calls - hidden; await sleep(6000); const later = calls - hidden - back; await other.close(); await p.close(); return [vis === "hidden" && hidden === 0 && back === 1 && later >= 2 && later <= 5, { vis, hidden, back, later }]; });
  const brain = async () => { const p = await browser.newPage(); p.on("pageerror", e => console.log(label, "pageerror", e.message)); await p.goto(url + "/brain", { waitUntil: "load" }); await p.waitForFunction(() => document.querySelector("#live-list .la"), { timeout: 15000 }); await sleep(300); return p; };
  await check("Brain: focus stays on a Follow button for 5 s", async () => { const p = await brain(); await p.focus("#live-list [data-follow]"); await sleep(5000); const b = await p.evaluate(() => document.activeElement.tagName); await p.close(); return [b === "BUTTON", b]; });
  await check("Brain: click on an agent fires when held for 2.5 s", async () => { const p = await brain(); const h = await p.$("#live-list .la:last-child .ar b"); const k = await p.evaluate(() => document.querySelector("#live-list .la:last-child").dataset.k); await straddle(p, h); const o = await p.evaluate(k => document.querySelector(`#live-list .la[data-k="${CSS.escape(k)}"]`).classList.contains("open"), k); await p.close(); return [o, o]; });
  await check("Brain: focus stays on a Follow button while another agent works", async () => { const p = await brain(); await p.evaluate(() => { const l = [...document.querySelectorAll("#live-list .la")].find(e => e.dataset.k.includes("a2")); l.querySelector("[data-follow]").focus(); }); for (let i = 0; i < 3; i++) { append(sub("b2"), result(i ? "y" + (i - 1) : "x9", 0), tool("y" + i, "Read", { file_path: main }, 0)); await sleep(1700); } const b = await p.evaluate(() => document.activeElement.dataset.follow || document.activeElement.tagName); await p.close(); return [b.includes("a2"), b.slice(-20)]; });
  const last = await open(`#open=${A}`); await drawer(last, "Report"); await last.screenshot({ path: outFile.replace(/json$/, "png") }); await last.close();
  await check("disconnected sign appears when the server is gone", async () => { const p = await open(); server.kill("SIGKILL"); await sleep(9000); const t = await p.evaluate(() => document.querySelector("#live").textContent); await p.close(); return [t.includes("disconnected"), t]; });
  await browser.close();
  fs.writeFileSync(outFile, JSON.stringify({ label, results }, null, 1));
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });

import test from "node:test";
import assert from "node:assert/strict";
import { applyRules, buildReviewerPrompt, parseProviderOverrides, parseRules, parseVerdict, reviewerActive, splitCommand, summarizeApproval } from "./core.ts";

const command = (line) => summarizeApproval({ kind: "approval", reason: null, availableDecisions: ["allow_once", "deny"], subject: { kind: "command", itemId: "i", command: line, cwd: "/w", actions: [], sessionGrant: null } });
const tool = (name, title) => summarizeApproval({ kind: "approval", reason: "needs it", availableDecisions: ["allow_once", "deny"], subject: { kind: "tool_use", itemId: "i", tool: name, presentation: { label: "x", icon: "x", ...(title ? { title } : {}) } } });
const rules = (text) => parseRules(text).rules;

test("summarizes approvals and skips plans and non-approvals", () => {
  assert.equal(command("npm test").headline, "npm test");
  assert.equal(tool("mcp_bb-bridge_check_ui").tool, "mcp_bb-bridge_check_ui");
  assert.deepEqual(tool("t", "Run thing").details, ["Title: Run thing", "Agent's stated reason: needs it"]);
  const grant = summarizeApproval({ kind: "approval", reason: null, availableDecisions: ["allow_once"], subject: { kind: "permission_grant", itemId: "i", toolName: "edit", permissions: { network: { enabled: true }, fileSystem: { read: [], write: ["/etc"] } } } });
  assert.equal(grant.headline, "edit: grant write /etc; network access");
  assert.equal(summarizeApproval({ kind: "approval", reason: null, availableDecisions: ["allow_once"], subject: { kind: "plan", itemId: "i", plan: "p", planFilePath: null } }), null);
  assert.equal(summarizeApproval({ kind: "user_question", questions: [] }), null);
});

test("parses rules and reports bad lines", () => {
  const parsed = parseRules("command(git status) # comment\n\nnonsense\nmcp(github/*)\ntool()");
  assert.deepEqual(parsed.rules.map((rule) => rule.source), ["command(git status)", "mcp(github/*)"]);
  assert.deepEqual(parsed.errors, ["nonsense", "tool()"]);
});

test("command rules: every part must be allowed, any part denied wins, hidden execution needs an exact rule", () => {
  const allow = rules("command(git)\ncommand(npm run *)");
  const deny = rules("command(rm -rf)");
  assert.equal(applyRules(command("git status && git log"), allow, deny)?.decision, "allow");
  assert.equal(applyRules(command("npm run build | tee out"), allow, deny), null);
  assert.equal(applyRules(command("git status && rm -rf /"), allow, deny)?.decision, "deny");
  assert.equal(applyRules(command("git log $(whoami)"), allow, deny), null);
  assert.equal(applyRules(command("gitx status"), allow, deny), null);
  const split = rules("command(git status)\ncommand(git diff)");
  assert.equal(applyRules(command("git status && git diff"), split, [])?.decision, "allow");
  assert.equal(applyRules(command("git status && git push"), split, []), null);
  assert.equal(splitCommand("echo `id`"), null);
  assert.deepEqual(splitCommand("a; b || c"), ["a", "b", "c"]);
});

test("mcp, tool and file rules", () => {
  assert.equal(applyRules(tool("mcp_bb-bridge_check_ui"), rules("mcp(bb-bridge/*)"), [])?.decision, "allow");
  assert.equal(applyRules(tool("mcp__github__list_issues"), rules("mcp(github/list_*)"), [])?.decision, "allow");
  assert.equal(applyRules(tool("mcp_github_delete_repo"), rules("mcp(github/list_*)"), []), null);
  assert.equal(applyRules(tool("read_file"), rules("tool(read_*)"), [])?.decision, "allow");
  const write = summarizeApproval({ kind: "approval", reason: null, availableDecisions: ["allow_once"], subject: { kind: "file_change", itemId: "i", writeScope: "/tmp/out", sessionGrant: null } });
  assert.equal(applyRules(write, rules("file(/tmp/*)"), [])?.decision, "allow");
  assert.equal(applyRules(write, rules("file(/tmp/*)"), rules("file(/tmp/out)"))?.decision, "deny");
});

test("reads the model's verdict and falls back to ask", () => {
  assert.deepEqual(parseVerdict('thinking...\n{"decision":"deny","reason":"deletes data"}'), { decision: "deny", reason: "deletes data" });
  assert.deepEqual(parseVerdict('{"decision":"maybe"}'), { decision: "ask", reason: "The reviewer gave no readable verdict." });
  assert.equal(parseVerdict("no json").decision, "ask");
  assert.equal(parseVerdict('{"decision":"allow"}').reason, "No reason given.");
});

test("prompt carries the user's request and the action, and asks for JSON", () => {
  const prompt = buildReviewerPrompt(command("npm install left-pad"), { providerId: "opencode", threadTitle: "Deps", cwd: "/w", userRequest: "add left-pad" });
  assert.match(prompt, /add left-pad/);
  assert.match(prompt, /Command:\n<<<\nnpm install left-pad\n>>>/);
  assert.match(prompt, /"decision":"allow"\|"deny"\|"ask"/);
});

test("scope: full and native auto are left alone; thread beats provider beats default", () => {
  const base = { permissionMode: "accept-edits", providerId: "p", providerHasAuto: false, threadOverride: null, providerOverride: null, defaultScope: "providers-without-auto", reviewNativeAutoEscalations: false };
  assert.equal(reviewerActive({ ...base, permissionMode: "full", threadOverride: "on" }).active, false);
  assert.equal(reviewerActive({ ...base, permissionMode: "auto", providerHasAuto: true }).active, false);
  assert.equal(reviewerActive({ ...base, permissionMode: "auto", providerHasAuto: true, reviewNativeAutoEscalations: true }).active, true);
  assert.equal(reviewerActive(base).active, true);
  assert.equal(reviewerActive({ ...base, providerHasAuto: true }).active, false);
  assert.equal(reviewerActive({ ...base, providerHasAuto: true, providerOverride: "on" }).active, true);
  assert.equal(reviewerActive({ ...base, providerOverride: "on", threadOverride: "off" }).active, false);
  assert.equal(reviewerActive({ ...base, defaultScope: "none" }).active, false);
  assert.deepEqual([...parseProviderOverrides("antigravity-plus=on\nbad line\nopencode = OFF # x")], [["antigravity-plus", "on"], ["opencode", "off"]]);
});

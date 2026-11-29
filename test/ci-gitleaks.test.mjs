// Behavioural tests of the gitleaks step of ci.yml (security audit of 2026-11-29, Watch).
// test/hygiene.test.mjs reads the workflow as text; these tests run the step's own script, with
// the download lines left out, over throwaway git repositories that hold made-up tokens, and check
// what the step does: a leak in the history must fail the step whatever the tree around it holds.
// The gitleaks binary is the one of the runner ($RUNNER_TEMP/gitleaks, put there by the step) or
// a gitleaks 8.30.1 on PATH; no network. Run with `npm test`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, describe, test } from "node:test";
import { ROOT } from "./helpers.mjs";

// A made-up GitHub personal access token (ghp_ and 36 characters), built from parts so that this
// file holds no string the scan of ci.yml would report.
const DUMMY_PAT = "ghp" + "_" + "Zq8vLm3Xc9TbR2yPw7NdK4sHf6JgA1eU5oXz";

/** The text as a UTF-16LE file, with the byte order mark that Windows tools write unless `bom` is false. */
const utf16 = (text, bom = true) => Buffer.concat([bom ? Buffer.from([0xff, 0xfe]) : Buffer.alloc(0), Buffer.from(text, "utf16le")]);

/** The gitleaks 8.30.1 binary: the runner's own, else the first one on PATH; null when there is none. */
function findGitleaks() {
  const dirs = [process.env.RUNNER_TEMP, ...(process.env.PATH ?? "").split(delimiter)].filter(Boolean);
  for (const dir of dirs) {
    const candidate = join(dir, "gitleaks");
    if (!existsSync(candidate)) continue;
    const version = spawnSync(candidate, ["version"], { encoding: "utf8" });
    if (version.status === 0 && version.stdout.trim() === "8.30.1") return candidate;
  }
  return null;
}
const GITLEAKS = findGitleaks();
// On a GitHub runner the binary is always there, so a missing one fails the test instead of skipping it.
const SKIP = GITLEAKS === null && !process.env.GITHUB_ACTIONS ? "gitleaks 8.30.1 is not installed" : false;

/**
 * The script of the gitleaks step of ci.yml, as the runner executes it, except for the four lines
 * that download, check and unpack the archive (the binary is already there).
 */
function stepScript() {
  const lines = readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8").split("\n");
  const step = lines.indexOf("      - name: gitleaks");
  assert.ok(step >= 0, "ci.yml has no gitleaks step");
  const run = lines.indexOf("        run: |", step);
  assert.ok(run > step, "the gitleaks step has no run: block");
  const body = [];
  for (const line of lines.slice(run + 1)) {
    if (line.trim() !== "" && line.search(/\S/) < 10) break;
    body.push(line.slice(10));
  }
  const script = body.filter((line) => !/^(?:archive=|curl |echo "\$\{GITLEAKS_SHA256\}|tar )/.test(line));
  assert.equal(body.length - script.length, 4, "the download lines of the step are not the four the test leaves out");
  assert.ok(script.some((line) => line.startsWith('"$RUNNER_TEMP/gitleaks" git ')), "the step does not run gitleaks");
  return script.join("\n");
}

const scratch = mkdtempSync(join(tmpdir(), "ci-gitleaks-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
let counter = 0;

/** A throwaway repository with the real .gitleaks.toml, and the runner directory the step expects. */
function fixture() {
  const dir = join(scratch, `case-${++counter}`);
  const repo = join(dir, "repo");
  const runnerTemp = join(dir, "runner-temp");
  mkdirSync(repo, { recursive: true });
  mkdirSync(runnerTemp);
  mkdirSync(join(dir, "home"));
  symlinkSync(GITLEAKS, join(runnerTemp, "gitleaks"));
  const env = {
    PATH: process.env.PATH,
    HOME: join(dir, "home"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
    NO_COLOR: "1",
  };
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: repo, env, encoding: "utf8" });
    assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  copyFileSync(join(ROOT, ".gitleaks.toml"), join(repo, ".gitleaks.toml"));
  git("add", ".gitleaks.toml");
  git("commit", "-q", "-m", "config");
  const scriptPath = join(dir, "step.sh");
  writeFileSync(scriptPath, stepScript());
  return {
    git,
    /** Writes a file (a string or a Buffer) and commits it, with everything else that changed. */
    commit(message, files) {
      for (const [name, content] of Object.entries(files)) {
        mkdirSync(join(repo, name, ".."), { recursive: true });
        writeFileSync(join(repo, name), content);
      }
      git("add", "-A", "-f");
      git("commit", "-q", "-m", message);
      return git("rev-parse", "HEAD");
    },
    /** Moves a tracked file, with `git mv`, and commits the move; `files` are written first (an edit after the move). */
    move(message, from, to, files = {}) {
      mkdirSync(join(repo, to, ".."), { recursive: true });
      git("mv", from, to);
      return this.commit(message, files);
    },
    /**
     * Runs the script of the step under `bash -e`, the runner's default shell, in the repository.
     * A push selects the whole history up to `head`; a pull request, the range base..head.
     */
    runStep({ event = "push", base = "", head = git("rev-parse", "HEAD") } = {}) {
      const env_ = { ...env, RUNNER_TEMP: runnerTemp, GITHUB_EVENT_NAME: event, BASE_SHA: base, HEAD_SHA: head };
      const result = spawnSync("bash", ["-e", scriptPath], { cwd: repo, env: env_, encoding: "utf8" });
      return { status: result.status, output: `${result.stdout}${result.stderr}` };
    },
  };
}

/** The step went red because gitleaks reported this rule at this file. */
function assertFinding(result, file) {
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /RuleID:\s+github-pat/, result.output);
  assert.match(result.output, new RegExp(`File:\\s+${file.replace(/\W/g, "\\$&")}\\b`), result.output);
}

describe("the gitleaks step of ci.yml", { skip: SKIP }, () => {
  test("controls: a token in the history fails the step, a clean history passes it", () => {
    const clean = fixture();
    clean.commit("readme", { "README.md": "nothing to see\n" });
    const passed = clean.runStep();
    assert.equal(passed.status, 0, passed.output);
    assert.match(passed.output, /no leaks found/);

    const leaking = fixture();
    leaking.commit("readme", { "README.md": "nothing to see\n" });
    leaking.commit("leak", { "leak.txt": `token=${DUMMY_PAT}\n` });
    leaking.commit("tip", { "README.md": "still nothing\n" });
    assertFinding(leaking.runStep(), "leak.txt");
  });

  // git writes a warning for some lines of .gitattributes while it renders a patch and exits 0, and
  // gitleaks 8.30.1 then logs "stderr is not empty", scans 0 or 1 commits and exits 0, so the step was
  // green over a history that holds a token (security audit of 2026-11-29, Watch). The step now
  // runs the git command of gitleaks itself and fails on any stderr output.
  describe("a .gitattributes line that git warns about", () => {
    for (const line of ["!*.txt foo", "*.txt $bad"]) {
      test(`fails the step over a history that holds a token (${line})`, () => {
        const f = fixture();
        f.commit("readme", { "README.md": "nothing to see\n" });
        f.commit("leak", { "leak.txt": `token=${DUMMY_PAT}\n` });
        f.commit("attributes", { ".gitattributes": `${line}\n` });
        const result = f.runStep();
        assert.notEqual(result.status, 0, `the step passed over a history that holds a token:\n${result.output}`);
        assert.doesNotMatch(result.output, /no leaks found/);
      });
    }

    test("fails the step when the token and the attributes arrive in the same commit", () => {
      const f = fixture();
      const base = f.commit("readme", { "README.md": "nothing to see\n" });
      const head = f.commit("leak and attributes", { "leak.txt": `token=${DUMMY_PAT}\n`, ".gitattributes": "!*.txt foo\n" });
      assert.notEqual(f.runStep().status, 0);
      const range = f.runStep({ event: "pull_request", base, head });
      assert.notEqual(range.status, 0, range.output);
      assert.doesNotMatch(range.output, /no leaks found/);
    });

    test("says what git wrote, whether or not the history holds a token", () => {
      const f = fixture();
      f.commit("readme", { "README.md": "nothing to see\n", ".gitattributes": "!*.txt foo\n" });
      const result = f.runStep();
      assert.equal(result.status, 1, result.output);
      assert.match(result.output, /Negative patterns are ignored/i);
    });

    test("still passes a clean history whose attributes git accepts", () => {
      const f = fixture();
      f.commit("readme", { "README.md": "nothing to see\n", ".gitattributes": "*.txt text eol=lf\n" });
      const result = f.runStep();
      assert.equal(result.status, 0, result.output);
      assert.match(result.output, /no leaks found/);
    });
  });

  // git classes a file as binary, and so prints "Binary files differ", by a NUL in its first 8000
  // bytes or by an attribute, and gitleaks cannot match a token whose characters NUL bytes interleave
  // even when --text renders it. The step used to refuse the files git counted as binary, so a bare
  // "diff" attribute (git then calls the file text) or a first NUL after byte 8000 let a UTF-16 token
  // through (security audit of 2026-11-29, Watch). It now counts the NUL bytes in the text gitleaks is
  // given, which no attribute and no offset changes.
  describe("a token whose characters NUL bytes interleave", () => {
    const readme = { "README.md": "nothing to see\n" };
    const utf16Token = () => utf16(`token=${DUMMY_PAT}\n`);

    test("control: a UTF-16 file with no attribute fails the step", () => {
      const f = fixture();
      f.commit("readme", readme);
      f.commit("windows export", { "t16.txt": utf16Token() });
      const result = f.runStep();
      assert.equal(result.status, 1, result.output);
      assert.match(result.output, /NUL bytes/);
      // The failure names the file, so the operator can find it.
      assert.match(result.output, /^ {2}t16\.txt$/m);
      assert.doesNotMatch(result.output, /README\.md/);
    });

    for (const attributes of ["* diff", "*.txt diff"]) {
      test(`fails the step when a "${attributes}" attribute makes git call it text`, () => {
        const f = fixture();
        f.commit("readme", readme);
        f.commit("windows export", { "t16.txt": utf16Token(), ".gitattributes": `${attributes}\n` });
        const result = f.runStep();
        assert.equal(result.status, 1, `the step passed over a UTF-16 token:\n${result.output}`);
        assert.match(result.output, /NUL bytes/);
      });
    }

    test("fails the step when the attribute arrives in a later commit than the file", () => {
      const f = fixture();
      f.commit("readme", readme);
      f.commit("windows export", { "t16.txt": utf16Token() });
      f.commit("attributes", { ".gitattributes": "*.txt diff\n" });
      const result = f.runStep();
      assert.equal(result.status, 1, `the step passed over a UTF-16 token:\n${result.output}`);
      assert.match(result.output, /NUL bytes/);
    });

    test("fails the step when the first NUL lies after byte 8000, which git does not look at", () => {
      const f = fixture();
      f.commit("readme", readme);
      const padding = Array.from({ length: 500 }, (_, index) => `line ${index} of padding text\n`).join("");
      const file = Buffer.concat([Buffer.from(padding), utf16(`token=${DUMMY_PAT}\n`, false)]);
      assert.ok(file.indexOf(0) > 8000, "the first NUL is not past byte 8000");
      f.commit("export with a long ASCII head", { "big.txt": file });
      const result = f.runStep();
      assert.equal(result.status, 1, `the step passed over a UTF-16 token:\n${result.output}`);
      assert.match(result.output, /NUL bytes/);
    });

    test("fails the step for the commits of a pull request", () => {
      const f = fixture();
      const base = f.commit("readme", readme);
      const head = f.commit("windows export", { "t16.txt": utf16Token(), ".gitattributes": "* diff\n" });
      const result = f.runStep({ event: "pull_request", base, head });
      assert.equal(result.status, 1, `the step passed over a UTF-16 token:\n${result.output}`);
      assert.match(result.output, /NUL bytes/);
    });

    test("scans an ASCII token in a file attributed -diff instead of refusing it", () => {
      const f = fixture();
      f.commit("readme", { ...readme, ".gitattributes": "*.txt -diff\n" });
      f.commit("leak", { "leak.txt": `token=${DUMMY_PAT}\n` });
      assertFinding(f.runStep(), "leak.txt");
    });

    test("passes a clean history, also one whose attributes say diff", () => {
      const f = fixture();
      f.commit("readme", { ...readme, ".gitattributes": "* diff\n" });
      f.commit("notes", { "notes.txt": "plain text\n" });
      const result = f.runStep();
      assert.equal(result.status, 0, result.output);
      assert.match(result.output, /no leaks found/);
    });
  });

  // The default configuration that gitleaks extends exempts some paths from every rule
  // (test/hygiene.test.mjs keeps the tracked files out of them). A file committed under such a path and
  // moved to another one was rendered by git as a rename, a header with no added line when the content
  // is unchanged and no added line for the unchanged lines otherwise, so gitleaks never saw the token
  // under the path it is scanned at (security audit of 2026-11-29, Watch). The step now renders a move
  // as a deletion and a full addition.
  describe("a token moved out of a path that gitleaks exempts", () => {
    const readme = { "README.md": "nothing to see\n" };
    const secret = `token=${DUMMY_PAT}\n`;
    const filler = Array.from({ length: 30 }, (_, index) => `padding line ${index}\n`).join("");

    for (const [from, to] of [
      ["vendor/github.com/acme/creds.txt", "notes.txt"],
      ["node_modules/pkg/creds.txt", "docs/notes.txt"],
      ["assets/creds.svg", "assets/creds.txt"],
    ]) {
      test(`fails the step when ${from} is renamed to ${to} with its content unchanged`, () => {
        const f = fixture();
        f.commit("readme", readme);
        f.commit("add under the exempt path", { [from]: secret });
        const before = f.runStep();
        assert.equal(before.status, 0, `the path is not exempt, so the test proves nothing:\n${before.output}`);
        f.move("move", from, to);
        assertFinding(f.runStep(), to);
      });
    }

    test("fails the step when most of the file is unchanged by the move and one line is added", () => {
      const f = fixture();
      f.commit("readme", readme);
      f.commit("add under the exempt path", { "vendor/github.com/acme/creds.txt": `${filler}${secret}` });
      f.move("move and append", "vendor/github.com/acme/creds.txt", "notes.txt", { "notes.txt": `${filler}${secret}appended line\n` });
      assertFinding(f.runStep(), "notes.txt");
    });

    test("fails the step for the commits of a pull request that moves the file", () => {
      const f = fixture();
      f.commit("readme", readme);
      const base = f.commit("add under the exempt path", { "vendor/github.com/acme/creds.txt": secret });
      const head = f.move("move", "vendor/github.com/acme/creds.txt", "notes.txt");
      assertFinding(f.runStep({ event: "pull_request", base, head }), "notes.txt");
    });

    test("control: the token committed straight at an ordinary path fails the step", () => {
      const f = fixture();
      f.commit("readme", readme);
      f.commit("leak", { "notes.txt": secret });
      assertFinding(f.runStep(), "notes.txt");
    });
  });

  test("fails the step when the revision it was given does not resolve", () => {
    const f = fixture();
    f.commit("readme", { "README.md": "nothing to see\n" });
    const missing = "0123456789abcdef0123456789abcdef01234567";
    assert.notEqual(f.runStep({ head: missing }).status, 0);
    assert.notEqual(f.runStep({ event: "pull_request", base: missing, head: f.git("rev-parse", "HEAD") }).status, 0);
  });
});

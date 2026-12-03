// Run with: node --test tests/
const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { spawn, spawnSync } = require("node:child_process")

const root = path.join(__dirname, "..")
const qml = fs.readdirSync(root).filter(f => f.endsWith(".qml"))
const read = f => fs.readFileSync(path.join(root, f), "utf8")
const pasteScript = path.join(root, "scripts", "paste.py")

function pidAlive(pid) {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8")
    const state = stat.slice(stat.lastIndexOf(")") + 2).trim().charAt(0)
    return state !== "Z"
  } catch {
    return false
  }
}

function makeFakeWlPaste(dir, body) {
  const bin = path.join(dir, "wl-paste")
  fs.writeFileSync(bin, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 })
  return `${dir}:${process.env.PATH}`
}

// A plain Qt text field reads the whole clipboard by itself; see BoundedField.qml.
test("every text input is a BoundedField", () => {
  for (const file of qml.filter(f => f !== "BoundedField.qml")) {
    assert.doesNotMatch(read(file), /^\s*(Ui\.|Controls\.)?(TextField|TextInput|TextEdit|TextArea)\s*\{/m, file)
  }
  assert.ok(qml.some(f => /^\s*BoundedField\s*\{/m.test(read(f))))
})

test("every BoundedField is told when its popup is open", () => {
  for (const file of qml) {
    const blocks = read(file).split(/^\s*BoundedField\s*\{/m).slice(1)
    for (const block of blocks) assert.match(block.split("\n").slice(0, 3).join("\n"), /live:/, file)
  }
})

test("BoundedField is a TextEdit that takes over every clipboard read via scripts/paste.py", () => {
  const source = read("BoundedField.qml")
  // TextEdit decides whether Paste is available from the offered formats;
  // TextInput (under TextField) fetches the offer to decide.
  assert.match(source, /^\s*TextEdit\s*\{/m)
  assert.doesNotMatch(source, /^\s*(Ui\.|Controls\.)?(TextField|TextInput|TextArea)\s*\{/m)
  // Its two fetch paths: the Paste key sequence and middle-click.
  assert.match(source, /event\.matches\(StandardKey\.Paste\)/)
  assert.match(source, /Keys\.priority: Keys\.BeforeItem/)
  assert.match(source, /acceptedButtons: Qt\.MiddleButton/)
  assert.doesNotMatch(source, /\.paste\(/)
  // No shell pipeline owned directly by Quickshell; delegates to scripts/paste.py.
  assert.doesNotMatch(source, /"bash", "-c"/)
  assert.match(source, /"python3", "-I", pasteScript/)
  assert.match(source, /pasteExit === 0 \? pasteOutput : ""/)

  const helper = fs.readFileSync(pasteScript, "utf8")
  assert.match(helper, /"timeout",\s*"--signal=KILL"/)
  assert.match(helper, /start_new_session=True/)
  assert.match(helper, /os\.killpg\(proc\.pid,\s*signal\.SIGKILL\)/)

  const sync = read("scripts/dev-sync.sh")
  assert.match(sync, /scripts\/paste\.py/)
})

test("paste.py accepts short and exact-limit text and rejects overflow", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clock-paste-"))
  try {
    let env = { ...process.env, PATH: makeFakeWlPaste(dir, 'printf "ok:%s" "$*"') }
    let r = spawnSync("python3", ["-I", pasteScript, "clipboard"], { env, encoding: "utf8" })
    assert.equal(r.status, 0)
    assert.equal(r.stdout, "ok:--no-newline --type text")

    r = spawnSync("python3", ["-I", pasteScript, "primary"], { env, encoding: "utf8" })
    assert.equal(r.status, 0)
    assert.equal(r.stdout, "ok:--no-newline --type text --primary")

    env = { ...process.env, PATH: makeFakeWlPaste(dir, "head -c 1024 /dev/zero | tr '\\0' 'a'") }
    r = spawnSync("python3", ["-I", pasteScript, "clipboard"], { env, encoding: "utf8" })
    assert.equal(r.status, 0)
    assert.equal(r.stdout.length, 1024)

    env = { ...process.env, PATH: makeFakeWlPaste(dir, "head -c 1025 /dev/zero | tr '\\0' 'a'") }
    r = spawnSync("python3", ["-I", pasteScript, "clipboard"], { env, encoding: "utf8" })
    assert.notEqual(r.status, 0)
    assert.equal(r.stdout, "")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("paste.py kills stalled wl-paste and children even if python3 is SIGKILLed on unload", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clock-paste-kill-"))
  const pidFile = path.join(dir, "pids")
  try {
    const env = {
      ...process.env,
      PID_FILE: pidFile,
      PATH: makeFakeWlPaste(dir, [
        'trap "" TERM',
        'sleep 60 &',
        'child=$!',
        'printf "%s %s\\n" "$$" "$child" > "$PID_FILE"',
        'wait "$child"',
      ].join("\n")),
    }
    const helper = spawn("python3", ["-I", pasteScript, "clipboard"], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    })
    // Wait until fake wl-paste and its child have recorded their PIDs.
    const startWait = Date.now()
    while (!fs.existsSync(pidFile) || fs.readFileSync(pidFile, "utf8").trim().split(/\s+/).length < 2) {
      assert.ok(Date.now() - startWait < 2000, "fake wl-paste did not start in time")
      await new Promise(res => setTimeout(res, 25))
    }
    const [wlPid, childPid] = fs.readFileSync(pidFile, "utf8").trim().split(/\s+/).map(Number)
    assert.ok(pidAlive(wlPid) && pidAlive(childPid), "helper processes should be running")

    // Simulate Quickshell unloading BoundedField during a stalled paste: SIGKILL python3 directly.
    helper.kill("SIGKILL")
    await new Promise(res => helper.once("exit", res))

    // timeout --signal=KILL 3 in its own session must terminate both wl-paste and its child within ~4.5 s.
    const deadline = Date.now() + 4500
    while ((pidAlive(wlPid) || pidAlive(childPid)) && Date.now() < deadline) {
      await new Promise(res => setTimeout(res, 50))
    }
    assert.equal(pidAlive(wlPid), false, `wl-paste (${wlPid}) survived SIGKILL of python3`)
    assert.equal(pidAlive(childPid), false, `child (${childPid}) survived SIGKILL of python3`)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("paste.py kills stalled wl-paste and children immediately on SIGTERM cancel", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clock-paste-term-"))
  const pidFile = path.join(dir, "pids")
  try {
    const env = {
      ...process.env,
      PID_FILE: pidFile,
      PATH: makeFakeWlPaste(dir, [
        'trap "" TERM',
        'sleep 60 &',
        'child=$!',
        'printf "%s %s\\n" "$$" "$child" > "$PID_FILE"',
        'wait "$child"',
      ].join("\n")),
    }
    const helper = spawn("python3", ["-I", pasteScript, "clipboard"], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    })
    const startWait = Date.now()
    while (!fs.existsSync(pidFile) || fs.readFileSync(pidFile, "utf8").trim().split(/\s+/).length < 2) {
      assert.ok(Date.now() - startWait < 2000, "fake wl-paste did not start in time")
      await new Promise(res => setTimeout(res, 25))
    }
    const [wlPid, childPid] = fs.readFileSync(pidFile, "utf8").trim().split(/\s+/).map(Number)
    assert.ok(pidAlive(wlPid) && pidAlive(childPid))

    const t0 = Date.now()
    helper.kill("SIGTERM")
    await new Promise(res => helper.once("exit", res))
    const elapsed = Date.now() - t0
    assert.ok(elapsed < 1000, `SIGTERM cancel took too long: ${elapsed}ms`)
    assert.equal(pidAlive(wlPid), false, `wl-paste (${wlPid}) survived SIGTERM cancel`)
    assert.equal(pidAlive(childPid), false, `child (${childPid}) survived SIGTERM cancel`)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

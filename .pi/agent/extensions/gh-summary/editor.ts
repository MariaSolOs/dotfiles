import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
type Run = (file: string, args: string[]) => Promise<string>;

function shellQuote(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}

function vimString(value: string): string {
    return `'${value.replace(/'/g, "''")}'`;
}

export const SOURCE_PANE_SCRIPT = `tell application "Ghostty"
    set config to new surface configuration
    return id of focused terminal of selected tab of front window
end tell`;

// Resolve `command` to an absolute path with pi's PATH, so panes launched
// with a different (login shell) environment still run the same binaries.
async function resolveExecutable(run: Run, command: string): Promise<string> {
    const resolved = (
        await run("/bin/sh", ["-c", 'command -v "$1"', "gh-summary", command])
    ).trim();
    if (!path.isAbsolute(resolved))
        throw new Error(`${command} must resolve to an executable path`);
    return resolved;
}

async function resolveNvim(run: Run): Promise<string> {
    try {
        return await resolveExecutable(run, process.env.NVIM_BIN || "nvim");
    } catch {
        throw new Error(
            "nvim must resolve to an executable path (or set NVIM_BIN)",
        );
    }
}

export async function checkEditor(run: Run): Promise<{
    nvim: string;
    terminalId: string;
}> {
    if (process.platform !== "darwin") {
        throw new Error(
            "The native pane launcher requires macOS and Ghostty 1.3 or newer",
        );
    }
    // Capture the pane at command invocation, not after the model finishes:
    // focus may move to another pane or window while generation is running.
    const terminalId = (
        await run("/usr/bin/osascript", ["-e", SOURCE_PANE_SCRIPT])
    ).trim();
    if (!terminalId) throw new Error("No focused Ghostty pane found");
    return { nvim: await resolveNvim(run), terminalId };
}

// Rex identifies pi's own pane through $REX_BLOCK, so unlike Ghostty there is
// no focus snapshot to race: the ID always names the pane pi is running in.
// Inspect it up front so a stale ID fails before any text is generated.
export async function checkRexEditor(run: Run): Promise<{
    nvim: string;
    rex: string;
    blockId: string;
}> {
    const blockId = process.env.REX_BLOCK;
    if (!blockId) throw new Error("REX_BLOCK is not set");
    const rex = await resolveExecutable(run, "rex");
    await run(rex, ["block", "inspect", blockId, "--json"]);
    return { nvim: await resolveNvim(run), rex, blockId };
}

// Prefer Rex whenever pi runs in one of its panes. Rex sets TERM_PROGRAM=rex,
// but tmux or nested terminals may overwrite it, so rely on REX_BLOCK and
// only rule it out when the variable has leaked into a Ghostty session.
export function inRex(env: NodeJS.ProcessEnv = process.env): boolean {
    return Boolean(env.REX_BLOCK) && env.TERM_PROGRAM !== "ghostty";
}

// How long a wrapper waits for pi to read the closed draft before deleting it
// anyway (e.g. because pi has exited): 200 * 0.05s.
const HANDOFF_ATTEMPTS = 200;

// Shell run after nvim exits when pi is watching the draft. It publishes the
// editor's exit status atomically, then blocks cleanup until pi acknowledges
// that it has read the final draft, so deletion cannot race the read.
export function handoffShell(directory: string): string {
    const statusPath = path.join(directory, "exit-status");
    return `printf '%s\\n' "$status" > ${shellQuote(statusPath + ".tmp")} &&
    /bin/mv -f ${shellQuote(statusPath + ".tmp")} ${shellQuote(statusPath)}
attempts=0
while [ ! -e ${shellQuote(path.join(directory, "ack"))} ] && [ "$attempts" -lt ${HANDOFF_ATTEMPTS} ]; do
    /bin/sleep 0.05
    attempts=$((attempts + 1))
done`;
}

export type ClosedDraft = { status: number; markdown: string };

// Poll for the wrapper's handoff instead of using fs.watch, which is unreliable
// across platforms for files created by other processes. Resolves undefined if
// the draft directory disappears without a handoff (pane killed by a signal or
// the wrapper timed out) or if watching is aborted.
export async function waitForDraftClose(
    directory: string,
    draftPath: string,
    signal: AbortSignal,
    intervalMs = 250,
): Promise<ClosedDraft | undefined> {
    const statusPath = path.join(directory, "exit-status");
    while (!signal.aborted) {
        try {
            const status = Number((await readFile(statusPath, "utf8")).trim());
            const markdown = await readFile(draftPath, "utf8");
            await writeFile(path.join(directory, "ack"), "", { mode: 0o600 });
            return { status, markdown };
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        try {
            await stat(directory);
        } catch {
            return undefined;
        }
        try {
            // Unref'd so a pending watcher never keeps pi's process alive.
            await sleep(intervalMs, undefined, { signal, ref: false });
        } catch {
            return undefined;
        }
    }
    return undefined;
}

export const CLOSE_PANE_SCRIPT = `on run argv
    tell application "Ghostty"
        set replyId to item 1 of argv
        if exists (first terminal whose id is replyId) then
            close (first terminal whose id is replyId)
        end if
    end tell
end run`;

// Shell commands that close the reply pane whose ID is in "$reply_id".
export function ghosttyClosePane(): string {
    return `/usr/bin/osascript -e ${shellQuote(CLOSE_PANE_SCRIPT)} "$reply_id"`;
}

export function rexClosePane(rex: string): string {
    return `${shellQuote(rex)} block close "$reply_id"`;
}

export async function saveDraft(
    markdown: string,
    nvim: string,
    closePane: string,
    tempRoot = os.tmpdir(),
    draftName = "pr-description",
    handoff = false,
): Promise<{ draftPath: string; wrapperPath: string; directory: string }> {
    const directory = await mkdtemp(path.join(tempRoot, `pi-${draftName}-`));
    const draftPath = path.join(directory, `${draftName}.md`);
    const vimPath = path.join(directory, `${draftName}.vim`);
    const wrapperPath = path.join(directory, `open-${draftName}.sh`);
    // Load personal nvim configuration as usual, then disable modelines before
    // opening model-generated text. Show Markdown punctuation, not concealment.
    const vimscript = `set nomodeline noexrc
execute 'edit ' . fnameescape(${vimString(draftPath)})
setlocal filetype=markdown noswapfile noundofile conceallevel=0 concealcursor= wrap linebreak
set nobackup nowritebackup
normal! gg
`;
    // Keep a parent shell alive to clean up after nvim. Ghostty can leave an
    // exited surface visible (e.g. on abnormal exits) and Rex keeps panes whose
    // program exits quickly, so explicitly close only the pane returned by split. Wait briefly for its ID if nvim exits before
    // openDraft finishes the launch handshake. Standalone script runs just clean up.
    const wrapper = `#!/bin/sh
managed=\${1:-}
pane_id_file=${shellQuote(path.join(directory, "pane-id"))}
cleanup() {
    trap - 0
    trap '' HUP INT TERM
    reply_id=''
    if [ "$managed" = '--close-pane' ]; then
        attempts=0
        while [ ! -s "$pane_id_file" ] && [ "$attempts" -lt 100 ]; do
            /bin/sleep 0.05
            attempts=$((attempts + 1))
        done
        if [ -s "$pane_id_file" ]; then
            IFS= read -r reply_id < "$pane_id_file"
        fi
    fi
    /bin/rm -rf -- ${shellQuote(directory)}
    if [ -n "$reply_id" ]; then
        ${closePane} >/dev/null 2>&1
    fi
}
trap cleanup 0
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
${shellQuote(nvim)} -n -i NONE -S ${shellQuote(vimPath)}
status=$?
${handoff ? handoffShell(directory) : ""}
exit "$status"
`;
    try {
        await writeFile(draftPath, markdown, { mode: 0o600 });
        await writeFile(vimPath, vimscript, { mode: 0o600 });
        await writeFile(wrapperPath, wrapper, { mode: 0o700 });
        return { draftPath, wrapperPath, directory };
    } catch (error) {
        await rm(directory, { recursive: true, force: true });
        throw error;
    }
}

export const OPEN_PANE_SCRIPT = `on run argv
    tell application "Ghostty"
        set sourceId to item 4 of argv
        set sourceTerminal to first terminal whose id is sourceId
        set config to new surface configuration
        set command of config to item 1 of argv
        set initial working directory of config to item 2 of argv
        set environment variables of config to {"PATH=" & item 3 of argv}
        set wait after command of config to false
        set replyTerminal to split sourceTerminal direction right with configuration config
        focus replyTerminal
        return id of replyTerminal
    end tell
end run`;

export async function openDraft(
    run: Run,
    wrapperPath: string,
    directory: string,
    terminalId: string,
): Promise<void> {
    // Pass dynamic strings as argv rather than interpolating them into
    // AppleScript. If the captured pane is gone, fail rather than split another.
    const replyId = (
        await run("/usr/bin/osascript", [
            "-e",
            OPEN_PANE_SCRIPT,
            `/bin/sh ${shellQuote(wrapperPath)} --close-pane`,
            directory,
            process.env.PATH ?? "/usr/bin:/bin",
            terminalId,
        ])
    ).trim();
    if (!replyId || replyId === terminalId) {
        throw new Error("Ghostty did not return a distinct reply pane ID");
    }
    // The wrapper owns deletion after reading this file, so it cannot disappear
    // while this handshake is in flight, even if nvim exits immediately.
    await writeFile(path.join(directory, "pane-id"), replyId + "\n", {
        mode: 0o600,
    });
}

// Split pi's Rex pane and run the wrapper in the new right-hand pane. Rex
// starts commands with the login shell's environment, so pass pi's PATH
// explicitly, like the Ghostty launcher, for nvim and its plugins.
export async function openRexDraft(
    run: Run,
    wrapperPath: string,
    directory: string,
    rex: string,
    blockId: string,
): Promise<void> {
    const output = await run(rex, [
        "split",
        "-b",
        blockId,
        "--split=right",
        "-c",
        directory,
        "--json",
        "--",
        "/usr/bin/env",
        `PATH=${process.env.PATH ?? "/usr/bin:/bin"}`,
        "/bin/sh",
        wrapperPath,
        "--close-pane",
    ]);
    let replyId: unknown;
    try {
        replyId = JSON.parse(output).block_ids?.[0];
    } catch {
        throw new Error(`Unexpected rex split output: ${output.trim()}`);
    }
    if (typeof replyId !== "string" || !replyId || replyId === blockId) {
        throw new Error("Rex did not return a distinct reply pane ID");
    }
    await writeFile(path.join(directory, "pane-id"), replyId + "\n", {
        mode: 0o600,
    });
}

// Linux/Hyprland replaces the new pane's shell with this wrapper. macOS
// Ghostty and Rex use saveDraft instead, including its ID-scoped close/cleanup.
function linuxWrapperScript(
    vimPath: string,
    directory: string,
    handoff: boolean,
): string {
    const devNvim = path.join(
        os.homedir(),
        "Code",
        "neovim",
        "build",
        "bin",
        "nvim",
    );
    const devRuntime = path.join(os.homedir(), "Code", "neovim", "runtime");

    return `#!/bin/sh
set +e
vimscript=${shellQuote(vimPath)}
tmpdir=${shellQuote(directory)}
# Clean up on every wrapper exit, including launch failures and editor errors.
# Signal handlers exit through the same trap; SIGKILL cannot be trapped.
trap 'rm -rf -- "$tmpdir"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
if [ -n "\${NVIM_BIN:-}" ]; then
  nvim_bin=$NVIM_BIN
elif command -v nvim >/dev/null 2>&1; then
  nvim_bin=$(command -v nvim)
elif [ -x ${shellQuote(devNvim)} ]; then
  nvim_bin=${shellQuote(devNvim)}
  if [ -d ${shellQuote(devRuntime)} ]; then
    VIMRUNTIME=${shellQuote(devRuntime)}
    export VIMRUNTIME
  fi
else
  echo "nvim not found in PATH and development build not found at ${devNvim}" >&2
  exit 127
fi
"$nvim_bin" -n -i NONE -S "$vimscript"
status=$?
${handoff ? handoffShell(directory) : ""}
# Like revisar, do not leave Ghostty showing an abnormal command exit after
# the editor finishes. The EXIT trap still deletes the temporary files.
exit 0
`;
}

async function saveLinuxDraft(
    markdown: string,
    tempRoot: string,
    draftName: string,
    handoff: boolean,
): Promise<{ draftPath: string; wrapperPath: string; directory: string }> {
    const directory = await mkdtemp(path.join(tempRoot, `pi-${draftName}-`));
    const draftPath = path.join(directory, `${draftName}.md`);
    const vimPath = path.join(directory, `${draftName}.vim`);
    const wrapperPath = path.join(directory, `open-${draftName}.sh`);
    const vimscript = `set nomodeline noexrc
execute 'edit ' . fnameescape(${vimString(draftPath)})
setlocal filetype=markdown noswapfile noundofile conceallevel=0
set nobackup nowritebackup
`;
    try {
        await writeFile(draftPath, markdown, { mode: 0o600 });
        await writeFile(vimPath, vimscript, { mode: 0o600 });
        await writeFile(
            wrapperPath,
            linuxWrapperScript(vimPath, directory, handoff),
            { mode: 0o700 },
        );
        return { draftPath, wrapperPath, directory };
    } catch (error) {
        await rm(directory, { recursive: true, force: true });
        throw error;
    }
}

async function commandExists(command: string): Promise<boolean> {
    try {
        await execFileAsync("/bin/sh", [
            "-c",
            `command -v ${shellQuote(command)} >/dev/null 2>&1`,
        ]);
        return true;
    } catch {
        return false;
    }
}

function runClipboardCommand(
    file: string,
    args: string[],
    input: string,
    waitForExit = false,
): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn(file, args, {
            stdio: ["pipe", "ignore", "pipe"],
        });
        let stderr = "";
        let settled = false;
        let settleTimer: NodeJS.Timeout | undefined;

        const settle = (error?: Error) => {
            if (settled) return;
            settled = true;
            if (settleTimer) clearTimeout(settleTimer);
            child.stderr.destroy();
            child.unref();
            if (error) reject(error);
            else resolve();
        };

        child.stderr.on("data", (chunk) => {
            stderr += String(chunk);
        });
        child.on("error", settle);
        child.on("close", (code) => {
            if (code === 0) settle();
            else
                settle(
                    new Error(
                        stderr.trim() || `${file} exited with code ${code}`,
                    ),
                );
        });

        child.stdin.end(input, () => {
            if (waitForExit) return;
            // Wayland/X11 clipboard tools often stay alive to serve future paste
            // requests. Once stdin is accepted, continue with Ghostty automation
            // instead of waiting forever for the clipboard owner to exit.
            settleTimer = setTimeout(() => settle(), 200);
        });
    });
}

export async function copyToClipboard(text: string): Promise<void> {
    if (process.platform === "darwin") {
        // pbcopy exits once it has read stdin, so wait for its real result.
        await runClipboardCommand("pbcopy", [], text, true);
        return;
    }
    if (await commandExists("wl-copy")) {
        await runClipboardCommand("wl-copy", [], text);
        return;
    }

    throw new Error("wl-copy is required for clipboard support on Linux");
}

async function sendHyprlandShortcut(shortcut: string): Promise<void> {
    await execFileAsync("hyprctl", [
        "dispatch",
        "sendshortcut",
        `${shortcut},activewindow`,
    ]);
}

async function openInGhosttyLinux(wrapperPath: string): Promise<void> {
    if (!(await commandExists("hyprctl"))) {
        throw new Error(
            "opening a Ghostty pane on Linux currently requires Hyprland's hyprctl",
        );
    }

    // Match the configured alt+shift+v (split right) and alt+shift+p (paste)
    // bindings. Replacing the pane's shell closes it when the wrapper exits.
    const command = `exec /bin/sh ${shellQuote(wrapperPath)}`;
    await copyToClipboard(command);

    await sendHyprlandShortcut("ALT SHIFT,V");
    await sleep(400);
    await sendHyprlandShortcut("ALT SHIFT,P");
    await sleep(100);
    await sendHyprlandShortcut(",Return");
}

// Where a Markdown pane will open. Ghostty on macOS snapshots the focused
// pane up front, Rex splits pi's own pane ($REX_BLOCK), and Hyprland can only
// split whichever window is active at open time.
export type EditorPane =
    | { kind: "ghostty"; nvim: string; terminalId: string }
    | { kind: "rex"; nvim: string; rex: string; blockId: string }
    | { kind: "hyprland" };

export async function prepareEditorPane(run: Run): Promise<EditorPane> {
    if (inRex()) return { kind: "rex", ...(await checkRexEditor(run)) };
    if (process.platform === "darwin")
        return { kind: "ghostty", ...(await checkEditor(run)) };
    if (process.platform === "linux") return { kind: "hyprland" };
    throw new Error(`Unsupported platform: ${process.platform}`);
}

// Terminal name for notifications, matching prepareEditorPane's choice.
export function terminalName(): string {
    return inRex() ? "Rex" : "Ghostty";
}

// Write `markdown` to a private temp draft and open it in nvim in a
// right-hand terminal pane. The pane's wrapper owns the draft directory from
// then on and deletes it when nvim exits; `handoff` additionally makes the
// wrapper wait for waitForDraftClose to read the final draft first. If the
// pane cannot be opened, the directory is removed before rethrowing.
export async function openMarkdownPane(
    run: Run,
    pane: EditorPane,
    markdown: string,
    draftName: string,
    handoff = false,
    tempRoot = os.tmpdir(),
): Promise<{ draftPath: string; directory: string }> {
    const draft =
        pane.kind === "hyprland"
            ? await saveLinuxDraft(markdown, tempRoot, draftName, handoff)
            : await saveDraft(
                  markdown,
                  pane.nvim,
                  pane.kind === "rex"
                      ? rexClosePane(pane.rex)
                      : ghosttyClosePane(),
                  tempRoot,
                  draftName,
                  handoff,
              );
    try {
        if (pane.kind === "ghostty") {
            await openDraft(
                run,
                draft.wrapperPath,
                draft.directory,
                pane.terminalId,
            );
        } else if (pane.kind === "rex") {
            await openRexDraft(
                run,
                draft.wrapperPath,
                draft.directory,
                pane.rex,
                pane.blockId,
            );
        } else {
            await openInGhosttyLinux(draft.wrapperPath);
        }
    } catch (error) {
        // Prefer reporting the launch failure over a cleanup failure.
        await rm(draft.directory, { recursive: true, force: true }).catch(
            () => {},
        );
        throw error;
    }
    return { draftPath: draft.draftPath, directory: draft.directory };
}

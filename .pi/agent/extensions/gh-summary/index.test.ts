import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
    mkdtemp,
    mkdir,
    readFile,
    readdir,
    rm,
    writeFile,
} from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import type {
    ExtensionAPI,
    ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { OPEN_PANE_SCRIPT, SOURCE_PANE_SCRIPT } from "./editor.ts";
import ghSummaryExtension from "./index.ts";

const exec = promisify(execFile);
const markdown = "Title: Fix the race\n\nRemoving the race condition.\n";
const curlyMarkdown =
    "Title: Fix the worker\u2019s \u201crace\u201d\n\n" +
    "Removing \u2018stale\u2019 state while keeping 'ASCII' and \"quotes\", caf\u00e9, and \u2192.\n";
const normalizedMarkdown =
    'Title: Fix the worker\'s "race"\n\n' +
    "Removing 'stale' state while keeping 'ASCII' and \"quotes\", caf\u00e9, and \u2192.\n";

async function fixture() {
    const root = await mkdtemp(path.join(process.cwd(), ".gh-summary-test-"));
    const bin = path.join(root, "bin");
    const drafts = path.join(root, "drafts");
    await mkdir(bin);
    await mkdir(drafts);
    const previousPath = process.env.PATH;
    const previousTmp = process.env.TMPDIR;
    const previousRex = process.env.REX_BLOCK;
    // Tests may run inside Rex; default to the Ghostty/Hyprland launchers.
    delete process.env.REX_BLOCK;
    // This is a stub executable, not a repository: tests never invoke real git
    // or inspect/mutate the user's special bare/sparse configuration checkout.
    await writeFile(
        path.join(bin, "git"),
        `#!/bin/sh
case "$1" in
  rev-parse)
    case "$2" in
      --show-toplevel) printf '%s\\n' "$PWD" ;;
      --short) printf 'abc123\\n' ;;
      # origin has the checked-out branch only when remote-behind exists.
      --verify)
        [ -f '${root}/remote-behind' ] &&
          [ "$4" = "refs/remotes/origin/$(/bin/cat '${root}/branch')^{commit}" ] ||
          exit 1 ;;
      HEAD)
        if /usr/bin/grep -qs '^commit' '${root}/git-writes'
        then printf 'committed\\n'; else printf 'previous\\n'; fi ;;
      *) exit 128 ;;
    esac ;;
  branch)
    if [ "$2" = --force ]; then printf '%s\\n' "$*" >> '${root}/git-writes'
    elif [ -f '${root}/branch' ]; then /bin/cat '${root}/branch'
    else printf 'feature\\n'; fi ;;
  status) printf ' M changed.ts\\n' ;;
  push)
    printf '%s\\n' "$*" >> '${root}/git-writes'
    if [ "$4" = "$(/bin/cat '${root}/reject-push' 2>/dev/null)" ]; then
      echo " ! [rejected] $4 -> $4 (non-fast-forward)" >&2; exit 1
    fi ;;
  add|commit|switch) printf '%s\\n' "$*" >> '${root}/git-writes' ;;
  diff) printf '%s\\n' 'diff --git a/changed.ts b/changed.ts' '+fixRace()' ;;
  ls-files) exit 0 ;;
  *) exit 1 ;;
esac
`,
        { mode: 0o700 },
    );
    // Stub gh: `pr view` reports the PR in pr.json when present; `pr edit` and
    // `pr create` record their argv and stdin body for assertions.
    await writeFile(
        path.join(bin, "gh"),
        `#!/bin/sh
case "$1 $2" in
  "pr view")
    if [ -f '${root}/pr.json' ]; then /bin/cat '${root}/pr.json'
    else echo 'no pull requests found for branch "feature"' >&2; exit 1; fi ;;
  "pr create")
    printf '%s\\n' "$@" > '${root}/gh-create-args'
    /bin/cat > '${root}/gh-create-body'
    printf 'https://github.com/o/r/pull/8\\n' ;;
  "pr edit")
    printf '%s\\n' "$@" > '${root}/gh-edit-args'
    /bin/cat > '${root}/gh-edit-body' ;;
  *) exit 1 ;;
esac
`,
        { mode: 0o700 },
    );
    process.env.PATH = `${bin}:${previousPath}`;
    process.env.TMPDIR = drafts;
    return {
        root,
        bin,
        drafts,
        async dispose() {
            if (previousPath === undefined) delete process.env.PATH;
            else process.env.PATH = previousPath;
            if (previousTmp === undefined) delete process.env.TMPDIR;
            else process.env.TMPDIR = previousTmp;
            if (previousRex === undefined) delete process.env.REX_BLOCK;
            else process.env.REX_BLOCK = previousRex;
            await rm(root, { recursive: true, force: true });
        },
    };
}

function harness(
    cwd: string,
    failure?: "prepare" | "model" | "launch",
    responseMarkdown = markdown,
    nvimPath = "/fake/nvim",
) {
    const notices: string[] = [];
    const messages: {
        customType: string;
        content: string;
        display: boolean;
    }[] = [];
    const editorTexts: string[] = [];
    let handler!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
    let modelCalls = 0;
    let captured = false;
    let launched = false;
    const pi = {
        on() {},
        sendMessage(message: (typeof messages)[number]) {
            messages.push(message);
        },
        registerCommand(name: string, definition: { handler: typeof handler }) {
            assert.equal(name, "gh-summary");
            handler = definition.handler;
        },
        async exec(file: string, args: string[]) {
            let stdout = "";
            if (args[1] === SOURCE_PANE_SCRIPT) {
                assert.equal(modelCalls, 0);
                if (failure === "prepare") throw new Error("No Ghostty pane");
                captured = true;
                stdout = "pi-pane-id\n";
            } else if (file === "/bin/sh") {
                stdout = args[3] === "rex" ? "/fake/rex\n" : `${nvimPath}\n`;
            } else if (file === "/fake/rex" && args[0] === "block") {
                assert.equal(modelCalls, 0);
                assert.deepEqual(args, [
                    "block",
                    "inspect",
                    "block:pi",
                    "--json",
                ]);
                if (failure === "prepare") throw new Error("No Rex pane");
                captured = true;
            } else if (file === "/fake/rex") {
                assert.equal(modelCalls, 1);
                assert.deepEqual(args.slice(0, 7), [
                    "split",
                    "-b",
                    "block:pi",
                    "--split=right",
                    "-c",
                    args[5],
                    "--json",
                ]);
                assert.match(args.at(-1)!, /--close-pane$/);
                if (failure === "launch") throw new Error("Split failed");
                launched = true;
                stdout = JSON.stringify({ block_ids: ["block:summary"] });
            } else {
                assert.equal(args[1], OPEN_PANE_SCRIPT);
                assert.equal(modelCalls, 1);
                // Generation may change focus; the captured source ID is used.
                assert.equal(args[5], "pi-pane-id");
                assert.match(args[2], /--close-pane$/);
                if (failure === "launch") throw new Error("Split failed");
                launched = true;
                stdout = "summary-pane-id\n";
            }
            return { stdout, stderr: "", code: 0, killed: false };
        },
    } as unknown as ExtensionAPI;
    const model = { id: "test-model" };
    const ctx = {
        cwd,
        model,
        hasUI: true,
        thinkingLevel: "off",
        sessionManager: { getBranch: () => [] },
        modelRegistry: {
            complete: async (
                selected: unknown,
                context: {
                    systemPrompt: string;
                    messages: { content: { text: string }[] }[];
                },
            ) => {
                modelCalls++;
                if (process.platform === "darwin") assert.ok(captured);
                assert.equal(selected, model);
                assert.match(
                    context.systemPrompt,
                    /ASCII apostrophes.*U\+0027/,
                );
                assert.match(context.systemPrompt, /double quotes.*U\+0022/);
                assert.match(context.messages[0].content[0].text, /fixRace/);
                if (failure === "model") throw new Error("Model failed");
                return {
                    stopReason: "stop",
                    content: [
                        {
                            type: "text",
                            text: `\`\`\`markdown\n${responseMarkdown}\`\`\``,
                        },
                    ],
                };
            },
        },
        ui: {
            notify: (text: string) => notices.push(text),
            setEditorText: (text: string) => editorTexts.push(text),
        },
    } as unknown as ExtensionCommandContext;
    ghSummaryExtension(pi);
    return {
        run: () => handler("Keep it concise", ctx),
        notices,
        messages,
        editorTexts,
        get modelCalls() {
            return modelCalls;
        },
        get launched() {
            return launched;
        },
    };
}

test("gh-summary uses the right-pane lifecycle with its own Markdown filename", async () => {
    const f = await fixture();
    try {
        const h = harness(f.root);
        await h.run();
        assert.ok(h.launched);
        assert.equal(h.modelCalls, 1);
        const entries = await readdir(f.drafts);
        assert.equal(entries.length, 1);
        const directory = path.join(f.drafts, entries[0]);
        assert.equal(
            await readFile(path.join(directory, "pr-description.md"), "utf8"),
            markdown,
        );
        assert.equal(
            await readFile(path.join(directory, "pane-id"), "utf8"),
            "summary-pane-id\n",
        );
        const wrapper = await readFile(
            path.join(directory, "open-pr-description.sh"),
            "utf8",
        );
        assert.match(wrapper, /trap cleanup 0/);
        assert.match(wrapper, /close \(first terminal whose id is replyId\)/);
        assert.ok(!wrapper.includes("System Events"));
        assert.match(wrapper, /exit-status/);
        assert.ok(
            h.notices.some((n) => /right-hand Ghostty\/neovim pane/.test(n)),
        );
        assert.match(h.notices.at(-1)!, /opens a draft PR/);
        assert.deepEqual(h.editorTexts, []);
    } finally {
        await f.dispose();
    }
});

test("normalizes curly quotes in saved drafts and editor recovery without changing other Unicode", async () => {
    for (const failure of [undefined, "launch"] as const) {
        const f = await fixture();
        try {
            const h = harness(f.root, failure, curlyMarkdown);
            await h.run();
            if (failure === "launch") {
                assert.deepEqual(h.editorTexts, [normalizedMarkdown]);
                assert.deepEqual(await readdir(f.drafts), []);
            } else {
                assert.ok(h.launched);
                const entries = await readdir(f.drafts);
                assert.equal(entries.length, 1);
                assert.equal(
                    await readFile(
                        path.join(f.drafts, entries[0], "pr-description.md"),
                        "utf8",
                    ),
                    normalizedMarkdown,
                );
            }
        } finally {
            await f.dispose();
        }
    }
});

test("preflight and model failures leave no summary files", async () => {
    const f = await fixture();
    try {
        for (const failure of ["prepare", "model"] as const) {
            const h = harness(f.root, failure);
            await h.run();
            assert.equal(h.modelCalls, failure === "prepare" ? 0 : 1);
            assert.ok(!h.launched);
            assert.match(
                h.notices.at(-1)!,
                failure === "prepare" ? /No Ghostty pane/ : /Model failed/,
            );
            assert.deepEqual(await readdir(f.drafts), []);
        }
    } finally {
        await f.dispose();
    }
});

test("split failure removes temporary files and recovers Markdown in pi's editor", async () => {
    const f = await fixture();
    try {
        const h = harness(f.root, "launch");
        await h.run();
        assert.match(h.notices.at(-1)!, /Split failed/);
        assert.deepEqual(h.editorTexts, [markdown]);
        assert.deepEqual(await readdir(f.drafts), []);
    } finally {
        await f.dispose();
    }
});

test("inside Rex, splits pi's own block and closes the reply block on exit", async () => {
    const f = await fixture();
    try {
        process.env.REX_BLOCK = "block:pi";
        const h = harness(f.root);
        await h.run();
        assert.ok(h.launched);
        assert.ok(h.notices.some((n) => /right-hand Rex\/neovim pane/.test(n)));
        const [entry] = await readdir(f.drafts);
        const directory = path.join(f.drafts, entry);
        assert.equal(
            await readFile(path.join(directory, "pane-id"), "utf8"),
            "block:summary\n",
        );
        const wrapper = await readFile(
            path.join(directory, "open-pr-description.sh"),
            "utf8",
        );
        assert.match(wrapper, /'\/fake\/rex' block close "\$reply_id"/);
        assert.ok(!wrapper.includes("osascript"));
    } finally {
        await f.dispose();
    }
});

test("Linux uses configured right-split/paste bindings and an exiting shell", async () => {
    const f = await fixture();
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const previousNvim = process.env.NVIM_BIN;
    const clipboard = path.join(f.root, "clipboard");
    const shortcuts = path.join(f.root, "shortcuts");
    try {
        await writeFile(
            path.join(f.bin, "wl-copy"),
            `#!/bin/sh\n/bin/cat > '${clipboard}'\n`,
            { mode: 0o700 },
        );
        await writeFile(
            path.join(f.bin, "hyprctl"),
            `#!/bin/sh\nprintf '%s\\n' "$@" >> '${shortcuts}'\n`,
            { mode: 0o700 },
        );
        const fakeNvim = path.join(f.bin, "nvim");
        await writeFile(fakeNvim, "#!/bin/sh\nexit 42\n", { mode: 0o700 });
        process.env.NVIM_BIN = fakeNvim;
        Object.defineProperty(process, "platform", { value: "linux" });
        const h = harness(f.root, undefined, curlyMarkdown);
        await h.run();
        assert.ok(
            h.notices.some((n) => /right-hand Ghostty\/neovim pane/.test(n)),
        );
        const keys = await readFile(shortcuts, "utf8");
        assert.match(keys, /ALT SHIFT,V,activewindow/);
        assert.match(keys, /ALT SHIFT,P,activewindow/);
        assert.ok(!keys.includes("CTRL_SHIFT,T"));
        const command = await readFile(clipboard, "utf8");
        assert.match(command, /^exec \/bin\/sh /);
        const entries = await readdir(f.drafts);
        assert.equal(
            await readFile(
                path.join(f.drafts, entries[0], "pr-description.md"),
                "utf8",
            ),
            normalizedMarkdown,
        );
        const wrapper = await readFile(
            path.join(f.drafts, entries[0], "open-pr-description.sh"),
            "utf8",
        );
        assert.ok(!wrapper.includes("osascript"));
        // The editor's nonzero exit must not keep the pane open as an error.
        await exec("/bin/sh", ["-c", command]);
        assert.deepEqual(await readdir(f.drafts), []);
    } finally {
        Object.defineProperty(process, "platform", platform);
        if (previousNvim === undefined) delete process.env.NVIM_BIN;
        else process.env.NVIM_BIN = previousNvim;
        await f.dispose();
    }
});

async function waitFor(predicate: () => Promise<boolean> | boolean) {
    for (let i = 0; i < 200; i++) {
        if (await predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail("timed out waiting for condition");
}

// Runs the real generated wrapper (standalone, without --close-pane) with a
// fake nvim that rewrites the draft and exits with the given status.
async function closeDraft(
    status: number,
    existingPr = true,
    branch = "feature",
    setup?: (root: string) => Promise<void>,
    expectedNotice?: RegExp,
) {
    const f = await fixture();
    try {
        await writeFile(path.join(f.root, "branch"), `${branch}\n`);
        // Stub the macOS clipboard (Linux uses wl-copy, stubbed separately).
        await writeFile(
            path.join(f.bin, "pbcopy"),
            `#!/bin/sh\n/bin/cat > '${f.root}/clipboard'\n`,
            { mode: 0o700 },
        );
        if (existingPr) {
            await writeFile(
                path.join(f.root, "pr.json"),
                JSON.stringify({
                    number: 7,
                    url: "https://github.com/o/r/pull/7",
                    state: "OPEN",
                }),
            );
        }
        const fakeNvim = path.join(f.bin, "fake-nvim");
        await writeFile(
            fakeNvim,
            `#!/bin/sh
draft="\${5%.vim}.md"
printf '%s\\n' 'Title: Edited \u2019title\u2019' '' 'Edited body.' > "$draft"
exit ${status}
`,
            { mode: 0o700 },
        );
        await setup?.(f.root);
        const h = harness(f.root, undefined, markdown, fakeNvim);
        await h.run();
        assert.match(
            h.notices.at(-1)!,
            expectedNotice ??
                (existingPr
                    ? /Closing nvim updates PR #7/
                    : branch === "main"
                      ? /creates a new branch off main named after the title, commits the worktree changes, pushes it to origin and opens a draft PR/
                      : /commits the worktree changes, pushes feature to origin and opens a draft PR/),
        );
        const [entry] = await readdir(f.drafts);
        const wrapper = path.join(f.drafts, entry, "open-pr-description.sh");
        assert.match(await readFile(wrapper, "utf8"), /exit-status/);
        // The wrapper propagates nvim's exit status.
        await exec("/bin/sh", [wrapper]).catch((error) =>
            assert.equal(error.code, status),
        );
        assert.deepEqual(await readdir(f.drafts), []);
        return { f, h };
    } catch (error) {
        await f.dispose();
        throw error;
    }
}

test("closing nvim updates the PR title and body from the edited draft", async () => {
    const { f, h } = await closeDraft(0);
    try {
        await waitFor(() => h.messages.length > 0);
        assert.deepEqual(
            h.messages.map(({ customType, content, display }) => ({
                customType,
                content,
                display,
            })),
            [
                {
                    customType: "gh-summary",
                    content: "Updated PR #7: https://github.com/o/r/pull/7",
                    display: true,
                },
            ],
        );
        assert.equal(
            await readFile(path.join(f.root, "gh-edit-args"), "utf8"),
            [
                "pr",
                "edit",
                "https://github.com/o/r/pull/7",
                "--title",
                "Edited 'title'",
                "--body-file",
                "-",
                "",
            ].join("\n"),
        );
        assert.equal(
            await readFile(path.join(f.root, "gh-edit-body"), "utf8"),
            "Edited body.\n",
        );
    } finally {
        await f.dispose();
    }
});

test("a nonzero nvim exit skips the PR update", async () => {
    const { f, h } = await closeDraft(1);
    try {
        await waitFor(() => /not updated/.test(h.notices.at(-1)!));
        assert.deepEqual(h.messages, []);
        assert.match(h.notices.at(-1)!, /status 1/);
        assert.deepEqual(
            (await readdir(f.root)).filter((n) => n.startsWith("gh-edit")),
            [],
        );
    } finally {
        await f.dispose();
    }
});

test("without a PR, closing nvim commits, pushes, and opens a draft PR", async () => {
    const { f, h } = await closeDraft(0, false);
    try {
        await waitFor(() => h.messages.length > 0);
        assert.equal(
            h.messages[0].content,
            "Opened draft PR #8: https://github.com/o/r/pull/8",
        );
        assert.equal(
            await readFile(path.join(f.root, "git-writes"), "utf8"),
            [
                "add --all",
                "commit --message Edited 'title'",
                "push --set-upstream origin feature",
                "",
            ].join("\n"),
        );
        assert.equal(
            await readFile(path.join(f.root, "gh-create-args"), "utf8"),
            [
                "pr",
                "create",
                "--draft",
                "--title",
                "Edited 'title'",
                "--body-file",
                "-",
                "",
            ].join("\n"),
        );
        assert.equal(
            await readFile(path.join(f.root, "gh-create-body"), "utf8"),
            "Edited body.\n",
        );
    } finally {
        await f.dispose();
    }
});

test("on the base branch, closing nvim creates a branch before committing and opening a PR", async () => {
    const { f, h } = await closeDraft(0, false, "main");
    try {
        await waitFor(() => h.messages.length > 0);
        assert.equal(
            h.messages[0].content,
            "Opened draft PR #8: https://github.com/o/r/pull/8",
        );
        assert.equal(
            await readFile(path.join(f.root, "git-writes"), "utf8"),
            [
                "switch --create edited-title",
                "add --all",
                "commit --message Edited 'title'",
                "push --set-upstream origin edited-title",
                "",
            ].join("\n"),
        );
        assert.ok(
            !(await readdir(f.root)).some((name) => name === "clipboard"),
        );
    } finally {
        await f.dispose();
    }
});

test("when origin's branch is ahead, closing nvim creates a branch before committing", async () => {
    const { f, h } = await closeDraft(
        0,
        false,
        "shared",
        (root) => writeFile(path.join(root, "remote-behind"), ""),
        /creates a new branch off shared named after the title, commits the worktree changes, pushes it to origin/,
    );
    try {
        await waitFor(() => h.messages.length > 0);
        assert.equal(
            await readFile(path.join(f.root, "git-writes"), "utf8"),
            [
                "switch --create edited-title",
                "add --all",
                "commit --message Edited 'title'",
                "push --set-upstream origin edited-title",
                "",
            ].join("\n"),
        );
    } finally {
        await f.dispose();
    }
});

test("a non-fast-forward push moves the commit to a new branch and opens the PR from it", async () => {
    const { f, h } = await closeDraft(
        0,
        false,
        "shared",
        (root) => writeFile(path.join(root, "reject-push"), "shared"),
        /commits the worktree changes, pushes shared to origin/,
    );
    try {
        await waitFor(() => h.messages.length > 0);
        assert.equal(
            h.messages[0].content,
            "Opened draft PR #8: https://github.com/o/r/pull/8",
        );
        assert.equal(
            await readFile(path.join(f.root, "git-writes"), "utf8"),
            [
                "add --all",
                "commit --message Edited 'title'",
                "push --set-upstream origin shared",
                "switch --create edited-title",
                "branch --force shared previous",
                "push --set-upstream origin edited-title",
                "",
            ].join("\n"),
        );
    } finally {
        await f.dispose();
    }
});

# Chat Apply

**Stop copy-pasting files one by one between your AI chat and VS Code.**

Chat Apply bridges the gap between web-based AI chats (Gemini, ChatGPT, Claude, etc.) and your local workspace — without API keys, heavy agent frameworks, or burning extra tokens.

Copy your project context in one click, paste it into your favorite chat, and apply multi-file creations, targeted patches, and deletions straight from your clipboard.

## Features

- **Apply from Clipboard (Cmd+Alt+V / Ctrl+Alt+V)**
  Parses structured ### FILE:, ### PATCH:, and ### DELETE: blocks from your clipboard and applies them directly to your workspace. Missing subdirectories are created automatically.
- **Targeted Patching (### PATCH:)**
  Uses clean SEARCH / REPLACE blocks instead of rewriting entire files — saves tokens, avoids truncated outputs, and preserves untouched code (including CRLF/LF line endings).
- **Safe One-Click Undo (Cmd+Alt+Z / Ctrl+Alt+Z)**
  Automatically snapshots affected files in memory before every apply. A temporary Undo Apply button appears in the status bar so you can revert creations, edits, and deletions (even deleted folders) in a single click.
- **Token-Optimized Copy Context (Cmd+Alt+C / Ctrl+Alt+C)**
  Scans your active workspace, filters out noise (node_modules, .git, lockfiles, minified assets, source maps, binaries, and files over 500 KB), and copies everything to your clipboard in a ready-to-paste format. Empty files are grouped into ### EMPTY FILES: and oversized files into ### SKIPPED LARGE FILES: so the AI knows they exist without wasting tokens.
- **Copy Instructions (Command Palette)**
  Run **Chat Apply: Copy Instructions** from the Command Palette (Cmd+Shift+P / Ctrl+Shift+P) to copy the prompt protocol (CHAT_APPLY_INSTRUCTIONS.md) straight to your clipboard when starting a new chat.
- **All or Nothing**
  If any operation fails, no file is changed. An error report is copied to your clipboard, ready to paste back into the chat.
- **Path Safety**
  Built-in path.relative guard blocks any suspicious paths trying to escape the workspace root.

## How It Works

1. Click **Copy Context** in the status bar (or press Cmd+Alt+C / Ctrl+Alt+C).
2. Paste the output into your AI chat along with the prompt protocol from CHAT_APPLY_INSTRUCTIONS.md.
3. Copy the AI's response.
4. Click **Apply Chat** (or press Cmd+Alt+V / Ctrl+Alt+V).
5. Changed your mind? Hit **Undo Apply** (Cmd+Alt+Z / Ctrl+Alt+Z).

## Format Reference

- **### FILE: path/to/file.ext** — creates or overwrites a file.
- **### PATCH: path/to/file.ext** — replaces exact code snippets using <<<<<<< SEARCH, =======, and >>>>>>> REPLACE.
- **### DELETE: path/to/file.ext** — removes a file or directory.
- **### CMD:** — proposes shell commands to run in the VS Code terminal (always prompts for confirmation: Run, Copy, or Skip).

## Shortcuts

| Action | macOS | Windows / Linux |
| :--- | :--- | :--- |
| Apply from Clipboard | Cmd+Alt+V | Ctrl+Alt+V |
| Undo Last Apply | Cmd+Alt+Z | Ctrl+Alt+Z |
| Copy Project Context | Cmd+Alt+C | Ctrl+Alt+C |

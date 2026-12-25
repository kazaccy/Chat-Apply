# Chat Apply
 
Use any web AI chat (ChatGPT, Claude, Gemini, Grok, TalkAI...) as a coding helper in VS Code. No API key and no browser extension: everything goes through your clipboard.
 
## How it works
 
1. Click the chat icon in the status bar (**New Chat**): instructions and project files are copied. Paste them into the chat and add your task.
2. Copy the answer (use the copy button of the code block).
3. Click **Apply Chat**, check the list or the diff, confirm.
 
## Features
 
- `FILE`, `PATCH`, `DELETE`, `CMD` and `READ` (the AI asks for files, you get them in the clipboard)
- Preview with diff before anything is written
- All or nothing: on any error nothing changes and a report is copied for the AI
- PATCH must match exactly one place
- Undo for the last 10 applies, kept after a window reload
- **Run and Copy Output** to send command results back to the chat
- **Copy Problems** to send errors and warnings to the chat
- **Copy Selected to Context** in the Explorer menu
- Copy Context respects `.gitignore` in git projects and `.chatignore` (same basic pattern syntax) and skips common secret files (this is a safety net, check before you paste)
- `.git`, `.vscode` and `node_modules` are protected
 
## Shortcuts
 
| Action | macOS | Windows / Linux |
| :--- | :--- | :--- |
| Apply | Cmd+Alt+V | Ctrl+Alt+J, V |
| Undo | Cmd+Alt+Z | Ctrl+Alt+J, Z |
| Copy Context | Cmd+Alt+C | Ctrl+Alt+J, C |
 
## Settings
 
`chatApply.confirm`: `deletes` (default), `always`, `never`. Commands always ask.
 
## Development
 
`npm test`

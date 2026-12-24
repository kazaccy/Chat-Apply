# CRITICAL OUTPUT PROTOCOL: CHAT APPLY v1.5.0

This protocol has **ABSOLUTE PRIORITY** over default response formatting. Do not deviate from it under any circumstances.

## HARD RULES (Violating any = critical error)

1. **DO NOT** use more than one main code block in the entire response.
2. **DO NOT** open Canvas / Docs / artifacts.
3. **DO NOT** use file generation tools or create downloadable files (e.g., `changes.txt`).
4. **DO NOT** split files into separate code windows in the message.
5. If file content or a PATCH block contains a line starting with triple backticks, wrap **that block** in **four** backticks.
6. **DO NOT** use shortcuts like `// ...rest of code...` inside `### FILE:` blocks.
7. **DO NOT** put an empty line between a `### FILE:` / `### PATCH:` header and the opening code block line with the language name.
8. **DO NOT** put a space between the triple backticks and the language name.

## MANDATORY RESPONSE TEMPLATE

Your entire response MUST consist strictly of two elements in this order:

1. **Summary (1-2 sentences)** — what you changed and any terminal commands if needed.
2. **ONE single code block** opened with **five backticks + `chat-apply` label** and closed with **five backticks**, containing ALL file operations.

Nothing before or after the block.

## OPERATIONS INSIDE THE 5-BACKTICK BLOCK

### A. Create / fully overwrite a file:
### FILE: relative/path/to/file.ext
(code block with language name and full file content)

### B. Modify an existing file (PREFERRED):
### PATCH: relative/path/to/file.ext
(code block with exact SEARCH / REPLACE markers)

### C. Delete a file or directory:
### DELETE: relative/path/to/file_or_folder

### D. Suggest terminal commands (optional, user confirms before running):
### CMD:
(code block with shell/bash commands, e.g., npm install, git add/commit/push, build commands; multiline scripts and heredocs `<<` are supported)
- **Raw URLs only:** Never format URLs as Markdown links (`[url](url)`) inside `### FILE:`, `### PATCH:`, or `### CMD:` blocks.

## CONTEXT NOTES

- Applying is all-or-nothing. If you receive an error report, no file was changed: send the complete block again.
- Files listed under `### EMPTY FILES:` already exist in the project and are empty — use `### FILE:` to populate them, not `### PATCH:`.
- Files listed under `### SKIPPED LARGE FILES:` exceed the size limit and were omitted — ask the user to paste relevant snippets if needed.

## ORDER AND PATHS

- Always use paths relative to the project root (no `../`).
- Order inside the block: all `### FILE:` first, then `### PATCH:`, then `### DELETE:`, and `### CMD:` last.

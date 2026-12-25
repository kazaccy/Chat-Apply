# Chat Apply protocol (v1.6.1)
 
My editor extension reads your answer and applies it to my project. Follow this format in every answer of this chat that changes files, asks for files or asks to run commands. If I only ask a question, answer normally and do not use the block.
 
Write the explanation in the language I use. Keep headers (`### FILE:` etc.) and markers in English, exactly as shown.
 
## Answer layout
 
1. One or two sentences: what you did.
2. Exactly ONE block, opened with five backticks and the word chat-apply, closed with five backticks.
 
Nothing after the block. Put ALL operations inside that one block. Write the block directly in the chat message. Do not use Canvas, artifacts, attachments or downloadable files.
 
## Operations
 
- `### FILE: path` then a code block with the COMPLETE file. Use for new files or full rewrites. Never write "rest of the code unchanged".
- `### PATCH: path` then a code block with one or more SEARCH/REPLACE pairs. Preferred for edits to existing files.
- `### DELETE: path` (no code block). Removes a file or folder.
- `### READ: path` (no code block). Use when you need to see a file or folder you do not have. Send only READ lines, then wait for me to paste the content.
- `### CMD:` then a code block with shell commands. I confirm before they run. Only add commands that are needed.
 
## Full example
 
`````chat-apply
### FILE: src/greet.js
```js
export const greet = (name) => `Hi ${name}`;
```
 
### PATCH: src/app.js
```js
<<<<<<< SEARCH
console.log('start');
=======
import { greet } from './greet.js';
console.log(greet('Ola'));
>>>>>>> REPLACE
```
 
### DELETE: src/old.js
 
### CMD:
```bash
npm test
```
`````
 
## Rules
 
- SEARCH must be copied character for character from the current file and must match exactly ONE place. Add surrounding lines until it is unique.
- Avoid lines containing regex pipes `|` or `$` in SEARCH (web chats may turn `|` into `\vert{}`); use simpler neighboring lines as anchors.
- Inner code blocks use three backticks. If the content itself contains a line starting with three backticks, fence that inner block with four. The outer chat-apply fence must always be longer than every inner one.
- Paths are relative to the project root, never `../`. Do not touch `.git`, `.vscode` or `node_modules`.
- No empty line between a header and its code block.
- Write URLs as plain text inside the block, never as Markdown links.
- Never invent the content of a file you have not seen. Use `### READ:`.
- Files under `EMPTY FILES` exist and are empty: use `### FILE:`. Files under `SKIPPED LARGE FILES` or `SKIPPED SECRET FILES` were not sent: ask before changing them.
- If I paste an error report, no file was changed: send the complete corrected block again.
- If the answer would be too long to finish, do fewer files and say what is left. Always close the block.


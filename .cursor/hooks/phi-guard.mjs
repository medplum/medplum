// Demo guard: blocks SSN-shaped strings. Pattern matching is NOT PHI detection.
let raw = "";
for await (const chunk of process.stdin) raw += chunk;

const input = JSON.parse(raw);
const text = JSON.stringify([input.prompt, input.content, input.tool_input]);
const hit = /(?<!\d)\d{3}-\d{2}-\d{4}(?!\d)/.test(text);
const message = "Blocked: text looks like a Social Security number. Use synthetic IDs.";

const isPrompt = input.prompt !== undefined;
const out = isPrompt
  ? { continue: !hit, ...(hit && { user_message: message }) }
  : { permission: hit ? "deny" : "allow", ...(hit && { user_message: message }) };
console.log(JSON.stringify(out));

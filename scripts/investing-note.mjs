// The journal on /investing. Plain text only: the page shows it as written.
// Read the latest: node --env-file=.env.local scripts/investing-note.mjs
// Add an entry:    node --env-file=.env.local scripts/investing-note.mjs "Title" < note.txt
import { readFileSync } from "node:fs";

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: key } = process.env;
const title = process.argv[2];
const headers = { apikey: key, authorization: `Bearer ${key}`, "content-type": "application/json" };
const url = `${SUPABASE_URL}/rest/v1/investing_notes`;

const body = title && readFileSync(0, "utf8").trim();
if (title && !body) throw new Error("The note is empty");
const res = await fetch(title ? url : `${url}?select=created_at,title,body&order=created_at.desc&limit=12`, {
  headers,
  ...(title && { method: "POST", body: JSON.stringify({ title, body }) }),
});
if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
if (title) console.log("Added:", title);
else for (const n of await res.json()) console.log(`## ${n.created_at} ${n.title}\n${n.body}\n`);

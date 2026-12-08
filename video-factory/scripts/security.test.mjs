import assert from "node:assert/strict";
import { test } from "node:test";
import { isSameOrigin } from "../lib/security.mjs";

test("same-origin guard accepts local same-host mutations", () => {
  assert.equal(isSameOrigin(new Request("http://127.0.0.1:3000/api/projects", { headers: { origin: "http://127.0.0.1:3000", host: "127.0.0.1:3000" } })), true);
});

test("same-origin guard rejects cross-site mutations", () => {
  assert.equal(isSameOrigin(new Request("http://127.0.0.1:3000/api/projects", { headers: { origin: "https://attacker.example", host: "127.0.0.1:3000" } })), false);
});

test("same-origin guard allows non-browser local clients without an Origin header", () => {
  assert.equal(isSameOrigin(new Request("http://127.0.0.1:3000/api/projects")), true);
});

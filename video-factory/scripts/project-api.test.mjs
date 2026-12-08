import assert from "node:assert/strict";
import { test } from "node:test";
import { validateProjectInput } from "../lib/projects.mjs";

test("generic project creation rejects private and local website targets before writing", async () => {
  for (const url of ["http://127.0.0.1/admin", "http://10.0.0.4/", "http://[::1]/", "http://service.internal/"]) {
    assert.throws(() => validateProjectInput({ url, prompt: "Make a short introduction.", durationSeconds: 30, formats: ["landscape"] }), /Local and private/);
  }
});

test("generic brief validator normalizes bare domains and checks format preferences", () => {
  const project = validateProjectInput({ url: "example.com/path", prompt: "Introduce the service.", durationSeconds: 60, formats: ["landscape", "portrait", "portrait"] });
  assert.equal(project.url, "https://example.com/path");
  assert.deepEqual(project.formats, ["landscape", "portrait"]);
  assert.equal(project.durationSeconds, 60);
});

import { expect, test } from "bun:test";
import { GitError } from "./errors.ts";
import { Identity } from "./identity.ts";

test("rejects what cannot go in an ident line", () => {
  for (
    const [name, email] of [["", "a@x"], ["a", " "], ["a <b>", "a@x"], ["a", "a@x>"], ["a\nb", "a@x"], ["a", "a@x\t"]]
  ) {
    expect(() => new Identity(name!, email!), `${name} ${email}`).toThrow(GitError);
  }
  expect(new Identity("Jane Doe", "jane@example.com").name).toBe("Jane Doe");
});

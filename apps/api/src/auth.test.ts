import { describe, expect, it } from "vitest";
import { currentSession } from "./auth";

describe("currentSession", () => {
  it("always asks for database-backed session state, including verified users", async () => {
    const calls: { query?: { disableCookieCache?: boolean } }[] = [];
    const auth = {
      api: {
        getSession: async (o: { headers: Headers; query?: { disableCookieCache?: boolean } }) => {
          calls.push(o);
          return { user: { id: "u", emailVerified: true }, session: { id: "s" } };
        },
      },
    };
    const session = await currentSession(auth, new Headers());
    expect(session?.user.id).toBe("u");
    expect(calls).toHaveLength(1);
    expect(calls[0].query).toEqual({ disableCookieCache: true });
  });
});

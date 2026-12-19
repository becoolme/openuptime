import { describe, expect, it } from "vitest";
import { databaseOptions, type Bindings } from "./env";

describe("databaseOptions", () => {
  it("uses named statements through Hyperdrive only", () => {
    expect(databaseOptions({ HYPERDRIVE: { connectionString: "postgres://hyperdrive/db" } } as Bindings, 1)).toEqual({ max: 1, prepare: true });
    expect(databaseOptions({ DATABASE_URL: "postgres://localhost/db" } as Bindings, 5)).toEqual({ max: 5, prepare: false });
  });
});

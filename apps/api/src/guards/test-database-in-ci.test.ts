import { describe, expect, it } from "vitest";

/**
 * The end-to-end suites in this package skip when TEST_DATABASE_URL is unset, which is the right behaviour for a
 * local run without a database and a false green everywhere else. In CI that must fail loudly instead: if the
 * database variable goes missing from the workflow, this test fails rather than letting dozens of suites skip
 * their way to a passing run that tested nothing. CI here is GitHub Actions (which sets GITHUB_ACTIONS) or an
 * explicit OPENUPTIME_REQUIRE_TEST_DB=1, as ci.yml sets for the check job.
 */
const requireTestDatabase = process.env.GITHUB_ACTIONS === "true" || process.env.OPENUPTIME_REQUIRE_TEST_DB === "1";

describe("test database in CI", () => {
  it("is configured instead of silently skipping every end-to-end suite", () => {
    if (!requireTestDatabase) return;
    expect(process.env.TEST_DATABASE_URL, "TEST_DATABASE_URL is required in CI: without it the api end-to-end suites skip and pass having tested nothing").toBeTruthy();
  });
});

import { afterEach, expect, it, vi } from "vitest";
import { emptyProfile } from "../models.js";

const profile = { ...emptyProfile(), target_roles: ["Engineer"], location: "Austin, TX" };
const posting = {
  title: "Engineer", organization: "Example", url: "https://example.org/jobs/1",
  locations: [{ label: "Austin, TX" }], description_text: "Build things.",
  salary: { min: 25, currency: "USD", period: "HOUR" }, work_arrangement: "hybrid",
};

async function adapter(mode?: string, key?: string) {
  vi.resetModules();
  vi.stubEnv("CAREERCLAW_THEJOBSAPI_MODE", mode);
  vi.stubEnv("CAREERCLAW_THEJOBSAPI_KEY", key);
  return (await import("../adapters/thejobsapi.js")).fetchTheJobsApiJobs;
}

afterEach(() => vi.unstubAllEnvs());

it("never enables account searches just because a key exists", async () => {
  const fetchFn = vi.fn<typeof fetch>();
  expect(await (await adapter(undefined, "example"))(profile, fetchFn)).toEqual([]);
  await expect((await adapter("account"))(profile, fetchFn)).rejects.toThrow("KEY");
  expect(fetchFn).not.toHaveBeenCalled();
});

it("keeps demo requests keyless and follows empty pages", async () => {
  const search = await adapter("demo", "example");
  const fetchFn = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ jobs: [], next_cursor: "more" }))
    .mockResolvedValueOnce(Response.json({ jobs: [null, posting, posting] }));
  const jobs = await search({ ...profile, work_mode: "hybrid" }, fetchFn);
  expect(jobs).toMatchObject([{
    title: "Engineer", location: "Austin, TX", salary_min: null, work_mode: "hybrid",
  }]);
  const [input, init] = fetchFn.mock.calls[1]!;
  const url = new URL(String(input));
  expect(url.pathname).toBe("/v1/demo/jobs");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    title: "Engineer", city: "Austin, TX", cursor: "more", limit: "25",
  });
  expect(new Headers(init?.headers).has("authorization")).toBe(false);
});

it("bounds account records and keeps the key out of the URL", async () => {
  const search = await adapter("account", "example");
  const jobs = Array.from({ length: 30 }, (_, i) => ({
    ...posting, url: `https://example.org/jobs/${i}`,
    salary: { min: i === 0 ? 80000 : 0, max: i === 2 ? 1500 : 95000, currency: "USD", period: i === 2 ? "WEEK" : "YEAR" },
  }));
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ jobs, next_cursor: "more" }));
  const results = await search({ ...profile, work_mode: "remote" }, fetchFn);
  expect(results).toHaveLength(25);
  expect(results[0]?.salary_min).toBe(80000);
  expect(results[1]).toMatchObject({ salary_min: null, salary_max: 95000 });
  expect(results[2]).toMatchObject({ salary_min: null, salary_max: 78000 });
  expect(fetchFn).toHaveBeenCalledOnce();
  const [input, init] = fetchFn.mock.calls[0]!;
  expect(new Headers(init?.headers).get("authorization")).toBe("Bearer example");
  expect(String(input)).not.toContain("example");
  expect(String(input)).not.toContain("city=");
  expect(String(input)).toContain("remote=true");
});

it.each([401, 402, 403, 429, 503])("does not retry or leak a %i error", async (status) => {
  const search = await adapter("account", "example");
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({ detail: "private", quota_exceeded: "job" }, { status }),
  );
  await expect(search(profile, fetchFn)).rejects.toThrow(status === 429 ? /allowance/ : new RegExp(`HTTP ${status}$`));
  expect(fetchFn).toHaveBeenCalledOnce();
});

it("keeps transport failures out of the briefing", async () => {
  const search = await adapter("demo");
  const fetchFn = vi.fn<typeof fetch>().mockRejectedValue(new Error("private"));
  await expect(search(profile, fetchFn)).rejects.toThrow("The Jobs API request failed");
});

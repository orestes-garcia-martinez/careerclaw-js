import { HTTP_TIMEOUT_MS, THEJOBSAPI_KEY, THEJOBSAPI_MODE, USER_AGENT } from "../config.js";
import { utcNow, type NormalizedJob, type UserProfile } from "../models.js";
import { stableId } from "./remoteok.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalize(job: unknown): NormalizedJob | null {
  if (!isRecord(job) || (job.country && job.country !== "US") || (job.status && job.status !== "active")) return null;
  const { title, organization, url, locations, work_arrangement, salary } = job;
  if (typeof title !== "string" || !title.trim() || typeof organization !== "string" || !organization.trim()) return null;
  if (typeof url !== "string" || !/^https?:\/\//i.test(url) || !URL.canParse(url)) return null;

  const pay = isRecord(salary) && salary.currency === "USD" ? salary : null;
  const factor = pay?.period === "WEEK" ? 52 : pay?.period === "YEAR" ? 1 : null;
  const annual = (value: unknown) =>
    factor && typeof value === "number" && Number.isFinite(value) && value > 0 ? value * factor : null;
  const mode = work_arrangement === "hybrid" || work_arrangement === "onsite" || work_arrangement === "remote"
    ? work_arrangement : job.remote === true ? "remote" : null;
  const labels = Array.isArray(locations)
    ? locations.flatMap((p) => isRecord(p) && typeof p.label === "string" ? [p.label] : [])
    : [];
  return {
    job_id: stableId(url),
    title: title.trim(),
    company: organization.trim(),
    location: labels.join("; ") || (mode === "remote" ? "Remote" : ""),
    description: typeof job.description_text === "string" ? job.description_text : "",
    url,
    source: "thejobsapi",
    salary_min: annual(pay?.min),
    salary_max: annual(pay?.max),
    work_mode: mode,
    experience_years: null,
    posted_at: typeof job.posted_at === "string" && Number.isFinite(Date.parse(job.posted_at)) ? job.posted_at : null,
    fetched_at: utcNow(),
  };
}

/** Send only the first target role and the applicable location filter. */
export async function fetchTheJobsApiJobs(
  profile: UserProfile,
  fetchFn: typeof fetch = fetch,
): Promise<NormalizedJob[]> {
  if (THEJOBSAPI_MODE === "off") return [];
  const demo = THEJOBSAPI_MODE === "demo";
  if (!demo && THEJOBSAPI_MODE !== "account") throw new Error("Invalid CAREERCLAW_THEJOBSAPI_MODE");
  const url = new URL(demo ? "https://api.thejobsapi.com/v1/demo/jobs" : "https://api.thejobsapi.com/v1/jobs");
  const headers: Record<string, string> = { "User-Agent": USER_AGENT };
  if (!demo) {
    if (!THEJOBSAPI_KEY) throw new Error("Account mode requires CAREERCLAW_THEJOBSAPI_KEY");
    headers.Authorization = `Bearer ${THEJOBSAPI_KEY}`;
    url.searchParams.set("country", "US");
    url.searchParams.set("description", "text");
  }
  const role = profile.target_roles?.find((r) => r.trim())?.trim();
  if (!role) throw new Error("Set a target role for The Jobs API");
  url.searchParams.set("title", role);
  if (profile.work_mode === "remote") {
    url.searchParams.set("remote", "true");
  } else if ((profile.work_mode === "onsite" || profile.work_mode === "hybrid") && profile.location?.trim()) {
    url.searchParams.set("city", profile.location.trim());
  }

  // A short page can have a cursor. Bound both requests and returned records.
  const jobs = new Map<string, NormalizedJob>();
  let remaining = 25;
  for (let page = 0; page < 3; page++) {
    url.searchParams.set("limit", String(remaining));
    const response = await fetchFn(url.href, {
      headers, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS), redirect: "error",
    }).catch(() => { throw new Error("The Jobs API request failed"); });
    if (response.status === 429) {
      const problem: unknown = await response.json().catch(() => null);
      throw new Error(isRecord(problem) && problem.quota_exceeded
        ? "The Jobs API allowance exhausted" : "The Jobs API rate limit reached");
    }
    if (!response.ok) throw new Error(`The Jobs API returned HTTP ${response.status}`);
    const body: unknown = await response.json().catch(() => null);
    if (!isRecord(body) || !Array.isArray(body.jobs)) throw new Error("Invalid response from The Jobs API");
    for (const item of body.jobs.slice(0, remaining)) {
      remaining--;
      const job = normalize(item);
      if (job) jobs.set(job.job_id, job);
    }
    const cursor = body.next_cursor;
    if (!remaining || typeof cursor !== "string" || !cursor || cursor === url.searchParams.get("cursor")) break;
    url.searchParams.set("cursor", cursor);
  }
  return [...jobs.values()];
}

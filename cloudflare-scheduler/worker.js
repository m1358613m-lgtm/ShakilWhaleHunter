/**
 * SHAKIL WHALE HUNTER — external 5-minute scheduler
 *
 * Deploy as a SEPARATE Cloudflare Worker (do not replace the existing
 * "shakil" market-data proxy Worker).
 *
 * Cloudflare Worker settings:
 *   Cron Trigger: every 5 minutes
 *   Secret: GH_TOKEN = GitHub fine-grained PAT with Actions: Read and write
 *   Variables:
 *     GH_OWNER = m1358613m-lgtm
 *     GH_REPO = ShakilWhaleHunter
 *     GH_WORKFLOW = whale-hunter-scan.yml
 *     GH_REF = main
 *
 * Keep the GitHub schedule enabled until this external trigger has been
 * deployed and verified. Then remove only the schedule trigger from the
 * GitHub workflow to prevent duplicate runs; retain workflow_dispatch.
 */

const API_VERSION = "2022-11-28";

export default {
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(dispatchScan(env));
  },

  async fetch(request, env) {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405 });
    }
    const ready = Boolean(env.GH_TOKEN && env.GH_OWNER && env.GH_REPO &&
      env.GH_WORKFLOW && env.GH_REF);
    return Response.json({
      service: "SHAKIL WHALE HUNTER scheduler",
      ready,
      schedule: "*/5 * * * *",
      note: "Health check only; scan dispatch happens on the Cloudflare Cron Trigger."
    }, { status: ready ? 200 : 503 });
  }
};

async function dispatchScan(env) {
  const required = ["GH_TOKEN", "GH_OWNER", "GH_REPO", "GH_WORKFLOW", "GH_REF"];
  const missing = required.filter((key) => !env[key]);
  if (missing.length) {
    throw new Error("Missing Cloudflare Worker settings: " + missing.join(", "));
  }

  const url = "https://api.github.com/repos/" +
    encodeURIComponent(env.GH_OWNER) + "/" +
    encodeURIComponent(env.GH_REPO) +
    "/actions/workflows/" + encodeURIComponent(env.GH_WORKFLOW) +
    "/dispatches";

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Accept": "application/vnd.github+json",
      "Authorization": "Bearer " + env.GH_TOKEN,
      "X-GitHub-Api-Version": API_VERSION,
      "Content-Type": "application/json",
      "User-Agent": "shakil-whale-hunter-cloudflare-scheduler"
    },
    body: JSON.stringify({ ref: env.GH_REF })
  });

  if (response.status !== 204) {
    const details = await response.text();
    throw new Error("GitHub workflow dispatch failed (" +
      response.status + "): " + details.slice(0, 1000));
  }

  console.log("Successfully dispatched SHAKIL WHALE HUNTER scan at " +
    new Date().toISOString());
}

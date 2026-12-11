/**
 * The GitHub REST plumbing shared by the release gates that read a draft
 * release's `latest.json`: `verify-updater-signatures.mjs` (#1830) and
 * `release-macos-floor.mjs` (#2687). Node builtins only: the jobs that run
 * them do no `npm ci`.
 */

/** An authenticated GitHub REST call that throws on any non-2xx status. */
export function githubCall(token) {
  return async (
    url,
    { method = "GET", accept = "application/vnd.github+json", body, contentType } = {},
  ) => {
    const res = await fetch(url, {
      method,
      body,
      headers: {
        accept,
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
        ...(contentType ? { "content-type": contentType } : {}),
      },
    });
    if (!res.ok) throw new Error(`${method} ${url} -> ${res.status} ${res.statusText}`);
    return res;
  };
}

/**
 * An asset's raw bytes. `arrayBuffer()` always yields bytes. Do NOT copy the
 * content-type-driven body parsing from `tauri-release.yml`'s github-script
 * step: that shape exists because octokit picks its parser from the response
 * content-type, which is whatever was recorded at upload time.
 */
export async function fetchAssetBytes(call, url) {
  return Buffer.from(await (await call(url, { accept: "application/octet-stream" })).arrayBuffer());
}

/**
 * Every asset on the release.
 *
 * Paginates rather than raising the page size, because the diagnosis on a miss
 * is an ASSERTION about the release ("latest.json is not attached"), and a
 * single page can only ever support "not on the page I asked for".
 * `per_page=100` alone moves the bound from 30 to 100; it does not remove it.
 * A release carries ~15 assets today, so this loop runs once — it is here so
 * the claim stays true if that ever stops being so.
 */
export async function listReleaseAssets(call, repo, releaseId) {
  const assets = [];
  for (let page = 1; ; page += 1) {
    const batch = await (
      await call(
        `https://api.github.com/repos/${repo}/releases/${releaseId}/assets?per_page=100&page=${page}`,
      )
    ).json();
    assets.push(...batch);
    if (batch.length < 100) break;
  }
  return assets;
}

/** The release's parsed `latest.json` and that asset, from an asset listing. */
export async function loadReleaseManifest(call, releaseId, assets) {
  const asset = assets.find((a) => a.name === "latest.json");
  if (!asset) {
    throw new Error(
      `latest.json is not attached to release ${releaseId} (searched ${assets.length} assets)`,
    );
  }
  const manifest = JSON.parse((await fetchAssetBytes(call, asset.url)).toString("utf8"));
  return { asset, manifest };
}

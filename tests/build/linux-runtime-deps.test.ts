/**
 * Regression pins for Linux runtime dependencies that the Tauri bundler cannot
 * see (#1227).
 *
 * These keep known fixes in place; they cannot find a new undeclared library.
 * `scripts/smoke/linux-package-smoke.sh` does that, by installing the real package
 * in the real distribution and loading the binary, and `linux-distro-check.yml`
 * repeats it every week on the published packages, because a distribution can drop
 * a library after we release.
 *
 * Package names must have been checked by installing them, never inferred from the
 * library's name: on Fedora the plausible `xdotool-libs` does not exist.
 *
 * Background: `tauri-cli`'s `tauri_config_to_bundle_settings()` emits a fixed
 * dependency list (libwebkit2gtk-4.1-0, libgtk-3-0, libappindicator3-1) plus
 * whatever `bundle.linux.{deb,rpm}.depends` says. It never reads the ELF. So a
 * DT_NEEDED entry added by any other means is invisible to packaging, and the
 * package installs cleanly and then fails to launch.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_NODE_VERSION } from "../../scripts/node-sidecar-version.mjs";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = join(__dirname, "../..");

const cargoLock = readFileSync(join(repoRoot, "src-tauri/Cargo.lock"), "utf8");
const tauriConf = JSON.parse(readFileSync(join(repoRoot, "src-tauri/tauri.conf.json"), "utf8")) as {
  bundle?: {
    linux?: {
      deb?: { depends?: string[] };
      rpm?: { depends?: string[] };
    };
  };
};

const debDepends = tauriConf.bundle?.linux?.deb?.depends ?? [];
const rpmDepends = tauriConf.bundle?.linux?.rpm?.depends ?? [];

/**
 * Crates that link a C library into `tandem-desktop` whose version the newest
 * distributions have moved past, so that Tandem installed there and didn't start
 * (1.6.1 on Ubuntu 26.10, Fedora 45 and Arch). Declaring the library would not
 * help: those distributions no longer have it.
 */
const C_LIBRARIES_LEFT_BEHIND: Record<string, string> = {
  "openssl-sys": "libssl.so.3 and libcrypto.so.3; OpenSSL 4 replaced them",
  "native-tls": "the way OpenSSL comes in on Linux; use rustls with `ring`",
  "libxdo-sys": "libxdo.so.3; xdotool 4 replaced it, and muda needs it no more",
  "aws-lc-sys": "nothing at run time, but a C build and a second rustls provider",
};

describe("C libraries that newer distributions dropped stay out of the app", () => {
  const packages = new Set(
    [...cargoLock.matchAll(/^name = "([^"]+)"$/gm)].map((m) => m[1] as string),
  );

  it("reads the lock file (guards the regex itself)", () => {
    expect(packages).toContain("tauri");
    expect(packages).toContain("rustls");
  });

  it.each(Object.entries(C_LIBRARIES_LEFT_BEHIND))("no %s", (name, why) => {
    expect(packages.has(name), `${name} is back in src-tauri/Cargo.lock: ${why}`).toBe(false);
  });
});

/**
 * The bundled Node is a second source of the same problem, and it moves with
 * the pin: Node 26's official Linux binaries need `libatomic.so.1`, which 22
 * and 24 do not (nodejs/node#60790). Current WebKitGTK packages happen to pull
 * the library in, but Ubuntu 22.04's original one (2.36.0) does not, so the
 * package declares it.
 *
 * Read from each line's own x64 `bin/node` with
 * `readelf -d bin/node | grep NEEDED`, listing what is not part of glibc or
 * the GCC C++ runtime every WebKitGTK install already needs. An unlisted major
 * fails: read its binary, never guess.
 */
const NODE_EXTRA_LIBS_BY_MAJOR: Record<
  number,
  { soname: string; deb: string; rpm: string; verifiedBy: string }[]
> = {
  22: [],
  24: [],
  26: [
    {
      soname: "libatomic.so.1",
      deb: "libatomic1",
      rpm: "libatomic.so.1()(64bit)",
      verifiedBy:
        "deb: `dpkg -S libatomic.so.1` on Ubuntu 24.04. rpm: the library and not a package " +
        "name, because Fedora calls the package `libatomic` and openSUSE `libatomic1`",
    },
  ],
};

describe("Linux libraries the bundled Node needs", () => {
  it("the package declares exactly what the pinned major's binary needs", () => {
    const major = Number(DEFAULT_NODE_VERSION.split(".")[0]);
    const libs = NODE_EXTRA_LIBS_BY_MAJOR[major];
    if (libs === undefined) {
      throw new Error(
        `no library list for Node ${major}; run readelf -d on its Linux bin/node and add a row`,
      );
    }
    expect(debDepends).toEqual(libs.map((lib) => lib.deb));
    expect(rpmDepends).toEqual(libs.map((lib) => lib.rpm));
  });
});

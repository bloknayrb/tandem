import { describe, expect, it } from "vitest";
import { dropAppImageMediaEnv } from "../../src/server/appimage-env.js";

describe("dropAppImageMediaEnv", () => {
  it("drops what the AppImage set for its own window and nothing else", () => {
    const env: NodeJS.ProcessEnv = {
      APPDIR: "/tmp/.mount_TandemAbc",
      GST_PLUGIN_SYSTEM_PATH_1_0: "/tmp/.mount_TandemAbc/usr/lib/gstreamer-1.0",
      GST_PLUGIN_SCANNER_1_0: "/tmp/.mount_TandemAbc/usr/lib/gst-plugin-scanner",
      GST_REGISTRY: "/home/bo/.cache/com.tandem.editor/gstreamer-registry.bin",
      GST_REGISTRY_REUSE_PLUGIN_SCANNER: "no",
      GST_DEBUG: "3",
      LD_LIBRARY_PATH: "/tmp/.mount_TandemAbc/usr/lib",
      PATH: "/usr/bin",
    };
    dropAppImageMediaEnv(env);
    expect(env).toEqual({
      APPDIR: "/tmp/.mount_TandemAbc",
      GST_DEBUG: "3",
      LD_LIBRARY_PATH: "/tmp/.mount_TandemAbc/usr/lib",
      PATH: "/usr/bin",
    });
  });

  it("keeps a registry the user chose", () => {
    const env: NodeJS.ProcessEnv = {
      APPDIR: "/tmp/.mount_TandemAbc",
      GST_REGISTRY: "/home/bo/r.bin",
    };
    dropAppImageMediaEnv(env);
    expect(env.GST_REGISTRY).toBe("/home/bo/r.bin");
  });

  it("keeps the user's own plugin folders and scanner setting", () => {
    const env: NodeJS.ProcessEnv = {
      APPDIR: "/tmp/.mount_TandemAbc",
      GST_PLUGIN_PATH: "/tmp/.mount_TandemAbc/usr/lib/gstreamer-1.0:/home/bo/plugins",
      GST_REGISTRY_REUSE_PLUGIN_SCANNER: "yes",
    };
    dropAppImageMediaEnv(env);
    expect(env.GST_PLUGIN_PATH).toBe("/home/bo/plugins");
    expect(env.GST_REGISTRY_REUSE_PLUGIN_SCANNER).toBe("yes");
  });

  it("changes nothing outside an AppImage", () => {
    const env: NodeJS.ProcessEnv = { GST_REGISTRY: "/home/bo/r.bin", GST_DEBUG: "3" };
    dropAppImageMediaEnv(env);
    expect(env).toEqual({ GST_REGISTRY: "/home/bo/r.bin", GST_DEBUG: "3" });
  });
});

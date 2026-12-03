import { test, expect } from "bun:test";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { MAX_PUBLIC_FILES, planPublicAssets, publishAssetsPlugin } from "./publish-assets";
import { createNitro, copyPublicAssets } from "nitro/builder";

test("exclude only byte-identical Explore folder twins and preserve sources", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "lokali-assets-"));
  try {
    const files = {
      "explore/en/rome/trevi.html": "canonical",
      "explore/en/rome/trevi/index.html": "canonical",
      "explore/en/rome/different.html": "new",
      "explore/en/rome/different/index.html": "old",
      "explore/en/rome/standalone/index.html": "unique",
      "explore/en/index.html": "language home",
      "explore/index.html": "home",
      "blog/post.html": "blog",
      "blog/post/index.html": "blog",
      "robots.txt": "robots",
      "sitemap.xml": "sitemap",
    };
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(root, name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content);
    }
    const plan = await planPublicAssets(root);
    expect(plan.scanned).toBe(11);
    expect(plan.retained).toBe(10);
    expect(plan.ignored).toEqual(["explore/en/rome/trevi/index.html"]);
    for (const [name, content] of Object.entries(files)) {
      expect(await readFile(path.join(root, name), "utf8")).toBe(content);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the public file budget leaves room below the 50,000-file upload ceiling", () => {
  expect(MAX_PUBLIC_FILES).toBe(47_000);
  expect(MAX_PUBLIC_FILES).toBeLessThan(50_000);
  expect(publishAssetsPlugin().apply).toBe("build");
});

test("Nitro's initialized copier excludes twins even when the Vite config return was not applied", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "lokali-nitro-assets-"));
  const publicDir = path.join(root, "public");
  await mkdir(path.join(publicDir, "explore/en/rome/trevi"), { recursive: true });
  await mkdir(path.join(publicDir, "explore/en/rome/unique"), { recursive: true });
  await writeFile(path.join(publicDir, "explore/en/rome/trevi.html"), "canonical");
  await writeFile(path.join(publicDir, "explore/en/rome/trevi/index.html"), "canonical");
  await writeFile(path.join(publicDir, "explore/en/rome/unique/index.html"), "unique");
  const nitro = await createNitro({
    rootDir: root,
    preset: "cloudflare-module",
    imports: false,
    modules: [publishAssetsPlugin().nitro],
    output: { dir: path.join(root, "out"), publicDir: path.join(root, "out/public"), serverDir: path.join(root, "out/server") },
  }, { dotenv: false });
  try {
    await copyPublicAssets(nitro);
    const output = await readdir(nitro.options.output.publicDir, { recursive: true });
    expect(output).toContain("explore/en/rome/trevi.html");
    expect(output).toContain("explore/en/rome/unique/index.html");
    expect(output).not.toContain("explore/en/rome/trevi/index.html");
    expect(await readFile(path.join(publicDir, "explore/en/rome/trevi/index.html"), "utf8")).toBe("canonical");
    await nitro.hooks.callHook("compiled", nitro);
  } finally {
    await nitro.close();
    await rm(root, { recursive: true, force: true });
  }
});
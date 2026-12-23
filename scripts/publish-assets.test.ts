import { test, expect } from "bun:test";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { MAX_PUBLIC_FILES, planPublicAssets, publishAssetsPlugin, stagePublicAssets } from "./publish-assets";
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
    expect(plan.files).not.toContain("explore/en/rome/trevi/index.html");
    expect(plan.files).toContain("explore/en/rome/different/index.html");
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
    const staged = nitro.options.publicAssets.find((asset) => asset.dir !== publicDir && asset.dir.includes("lokali-publish-public-"));
    expect(staged).toBeDefined();
    expect(staged?.ignore ?? []).toEqual([]);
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

test("stage thousands of twins without generating per-file glob ignores", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "lokali-many-twins-"));
  let stagedDir: string | undefined;
  try {
    for (let i = 0; i < 1500; i++) {
      const directory = path.join(root, "explore/en/city", `place-${i}`);
      await mkdir(directory, { recursive: true });
      await writeFile(directory + ".html", `place ${i}`);
      await writeFile(path.join(directory, "index.html"), `place ${i}`);
    }
    const staged = await stagePublicAssets(root);
    stagedDir = staged.dir;
    expect(staged.retained).toBe(1500);
    expect(staged.ignored).toHaveLength(1500);
    const files = await readdir(staged.dir, { recursive: true });
    expect(files.filter((file) => file.endsWith(".html"))).toHaveLength(1500);
    expect(files.some((file) => file.endsWith("index.html"))).toBe(false);
    expect(await readFile(path.join(root, "explore/en/city/place-1499/index.html"), "utf8")).toBe("place 1499");
  } finally {
    if (stagedDir) await rm(stagedDir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
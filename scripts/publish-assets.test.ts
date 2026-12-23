import { test, expect } from "bun:test";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { MAX_PUBLIC_FILES, pruneExploreTwins, publishAssetsPlugin } from "./publish-assets";
import { createNitro, copyPublicAssets } from "nitro/builder";

async function write(root: string, files: Record<string, string>) {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
}

test("remove only byte-identical Explore folder twins from the output", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "lokali-assets-"));
  try {
    await write(root, {
      "explore/en/rome/trevi.html": "canonical",
      "explore/en/rome/trevi/index.html": "canonical",
      "explore/en/rome/different.html": "new",
      "explore/en/rome/different/index.html": "old",
      "explore/en/rome/standalone/index.html": "unique",
      "explore/en/rome/mixed.html": "mixed",
      "explore/en/rome/mixed/index.html": "mixed",
      "explore/en/rome/mixed/extra.html": "extra",
      "explore/en/index.html": "language home",
      "explore/index.html": "home",
      "blog/post.html": "blog",
      "blog/post/index.html": "blog",
      "robots.txt": "robots",
    });
    const removed = await pruneExploreTwins(root);
    expect(removed.sort()).toEqual(["explore/en/rome/mixed/index.html", "explore/en/rome/trevi/index.html"]);
    const left = (await readdir(root, { recursive: true })).map((file) => file.split(path.sep).join("/"));
    expect(left).not.toContain("explore/en/rome/trevi");
    for (const kept of [
      "explore/en/rome/trevi.html",
      "explore/en/rome/different/index.html",
      "explore/en/rome/standalone/index.html",
      "explore/en/rome/mixed/extra.html",
      "explore/en/index.html",
      "explore/index.html",
      "blog/post/index.html",
      "robots.txt",
    ]) {
      expect(left).toContain(kept);
    }
    expect(await readFile(path.join(root, "explore/en/rome/trevi.html"), "utf8")).toBe("canonical");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the public file budget leaves room below the 50,000-file upload ceiling", () => {
  expect(MAX_PUBLIC_FILES).toBe(47_000);
  expect(publishAssetsPlugin().apply).toBe("build");
});

test("the built output loses the twins while public/ keeps them and is copied from directly", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "lokali-nitro-assets-"));
  const publicDir = path.join(root, "public");
  await write(publicDir, {
    "explore/en/rome/trevi.html": "canonical",
    "explore/en/rome/trevi/index.html": "canonical",
    "explore/en/rome/unique/index.html": "unique",
  });
  const nitro = await createNitro({
    rootDir: root,
    preset: "cloudflare-module",
    imports: false,
    modules: [publishAssetsPlugin().nitro],
    output: { dir: path.join(root, "out"), publicDir: path.join(root, "out/public"), serverDir: path.join(root, "out/server") },
  }, { dotenv: false });
  try {
    // No staging folder and no generated ignore patterns.
    const source = nitro.options.publicAssets.find((asset) => path.resolve(asset.dir) === publicDir);
    expect(source).toBeDefined();
    expect((source?.ignore || []).some((pattern) => String(pattern).includes("trevi"))).toBe(false);
    await copyPublicAssets(nitro);
    await nitro.hooks.callHook("compiled", nitro);
    const output = (await readdir(nitro.options.output.publicDir, { recursive: true })).map((file) => file.split(path.sep).join("/"));
    expect(output).toContain("explore/en/rome/trevi.html");
    expect(output).toContain("explore/en/rome/unique/index.html");
    expect(output).not.toContain("explore/en/rome/trevi/index.html");
    expect(await readFile(path.join(publicDir, "explore/en/rome/trevi/index.html"), "utf8")).toBe("canonical");
  } finally {
    await nitro.close();
    await rm(root, { recursive: true, force: true });
  }
});

import { copyFile, link, mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Plugin } from "vite";
import type { NitroModule } from "nitro/types";

// Leave room for bundles and deployment metadata below the 50,000-file limit.
export const MAX_PUBLIC_FILES = 47_000;

export async function planPublicAssets(publicDir: string) {
  let scanned = 0;
  const ignored: string[] = [];
  const files: string[] = [];
  async function walk(dir: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(file);
        continue;
      }
      scanned++;
      const relative = path.relative(publicDir, file).split(path.sep).join("/");
      files.push(relative);
      if (!relative.startsWith("explore/") || entry.name !== "index.html") continue;
      const sibling = dir + ".html";
      try {
        if (!(await stat(sibling)).isFile()) continue;
        const original = await readFile(file);
        const canonical = await readFile(sibling);
        // Retain unique content, standalone indexes and every canonical .html page.
        if (original.equals(canonical)) ignored.push(relative);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  await walk(publicDir);
  const retained = scanned - ignored.length;
  if (retained > MAX_PUBLIC_FILES) {
    throw new Error(`Public assets need curation: ${retained} files exceeds the ${MAX_PUBLIC_FILES}-file publish budget. No unique pages were removed.`);
  }
  const excluded = new Set(ignored);
  return { scanned, retained, ignored, files: files.filter((file) => !excluded.has(file)) };
}

// Nitro's glob matcher tests every file against every ignore pattern. Thousands
// of exact ignores make repeated scans quadratic. Stage the selected files once
// instead, so Nitro can scan/copy normally with no generated ignore patterns.
export async function stagePublicAssets(publicDir: string) {
  const plan = await planPublicAssets(publicDir);
  const dir = await mkdtemp(path.join(os.tmpdir(), "lokali-publish-public-"));
  let next = 0;
  try {
    await Promise.all(Array.from({ length: 16 }, async () => {
      while (next < plan.files.length) {
        const file = plan.files[next++];
        if (!file) continue;
        const destination = path.join(dir, file);
        await mkdir(path.dirname(destination), { recursive: true });
        try {
          // Hard links avoid duplicating the large public tree on the same disk.
          await link(path.join(publicDir, file), destination);
        } catch (error) {
          if (!["EXDEV", "EPERM", "EACCES", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
          await copyFile(path.join(publicDir, file), destination);
        }
      }
    }));
    return { ...plan, dir };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

export function publishAssetsPlugin(): Plugin & { nitro: NitroModule } {
  return {
    name: "lokali-publish-assets",
    apply: "build",
    enforce: "pre",
    // Configure the actual Nitro instance after its asset defaults have resolved.
    // A Vite config-hook return alone can arrive after Nitro has initialized.
    nitro: {
      name: "lokali-publish-assets",
      async setup(nitro) {
        if (nitro.options.dev) return;
        const publicDir = path.resolve(nitro.options.rootDir, "public");
        const plan = await stagePublicAssets(publicDir);
        for (const asset of nitro.options.publicAssets) {
          if (path.resolve(asset.dir) !== publicDir) continue;
          asset.dir = plan.dir;
        }
        nitro.hooks.hook("close", () => rm(plan.dir, { recursive: true, force: true }));
        console.info(`[lokali-publish-assets] Staged ${plan.retained} public files; excluded ${plan.ignored.length} identical Explore twins without per-file glob ignores.`);
        nitro.hooks.hook("compiled", async () => {
          let files = 0;
          async function count(dir: string): Promise<void> {
            for (const entry of await readdir(dir, { withFileTypes: true })) {
              if (entry.isDirectory()) await count(path.join(dir, entry.name));
              else files++;
            }
          }
          await count(nitro.options.output.dir);
          console.info(`[lokali-publish-assets] Final output contains ${files} files (publish limit: 50,000).`);
          if (files > MAX_PUBLIC_FILES) {
            throw new Error(`Final output contains ${files} files, exceeding the ${MAX_PUBLIC_FILES}-file publish budget.`);
          }
        });
      },
    },
    config() {
      // Nitro owns public copying; prevent Vite from copying excluded twins first.
      return {
        build: { copyPublicDir: false },
        environments: { client: { build: { copyPublicDir: false } } },
      };
    },
  };
}
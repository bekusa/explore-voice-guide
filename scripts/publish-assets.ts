import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { Plugin } from "vite";

// Leave room for bundles and deployment metadata below the 50,000-file limit.
export const MAX_PUBLIC_FILES = 47_000;

export async function planPublicAssets(publicDir: string) {
  let scanned = 0;
  const ignored: string[] = [];
  async function walk(dir: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(file);
        continue;
      }
      scanned++;
      const relative = path.relative(publicDir, file).split(path.sep).join("/");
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
  return { scanned, retained, ignored };
}

export function publishAssetsPlugin(): Plugin {
  return {
    name: "lokali-publish-assets",
    apply: "build",
    enforce: "pre",
    async config(config) {
      const publicDir = path.resolve(config.root ?? process.cwd(), "public");
      const plan = await planPublicAssets(publicDir);
      console.info(`[lokali-publish-assets] ${plan.scanned} source files; excluded ${plan.ignored.length} identical Explore twins; publishing ${plan.retained} public files.`);
      // Nitro owns public copying; prevent Vite from copying excluded twins first.
      // Explicitly register the source so Nitro does not auto-add it without ignores.
      return {
        build: { copyPublicDir: false },
        environments: { client: { build: { copyPublicDir: false } } },
        nitro: {
          publicAssets: [{
            dir: publicDir,
            baseURL: "/",
            // Nitro resolves non-wildcard ignores relative to rootDir, not asset.dir.
            ignore: plan.ignored.map((file) => path.join(publicDir, file).replace(/([*?\[\]{}()!\\])/g, "\\$1")),
          }],
        },
      };
    },
  };
}
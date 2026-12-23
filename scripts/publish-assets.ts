import { readdir, readFile, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import type { Plugin } from "vite";
import type { NitroModule } from "nitro/types";

// Leave room for bundles and deployment metadata below the 50,000-file limit.
export const MAX_PUBLIC_FILES = 47_000;

// Every Explore page exists as `<slug>.html` and as a `<slug>/index.html` twin.
// Remove the twin from the BUILT output when it is byte-identical to its
// canonical sibling. The source tree in public/ is never touched, and nothing
// is staged or copied elsewhere: staging the tree into the OS temp folder made
// the hosted build run past its time limit.
export async function pruneExploreTwins(publicOutDir: string) {
  const removed: string[] = [];
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const names = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const child = path.join(dir, entry.name);
      await walk(child);
      // Standalone indexes (no sibling .html) and differing content are kept.
      if (!names.has(entry.name + ".html")) continue;
      const twin = path.join(child, "index.html");
      let original: Buffer;
      try {
        original = await readFile(twin);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      const canonical = await readFile(child + ".html");
      if (!original.equals(canonical)) continue;
      await unlink(twin);
      removed.push(path.relative(publicOutDir, twin).split(path.sep).join("/"));
      // Drop the folder when the twin was its only content.
      await rmdir(child).catch(() => undefined);
    }
  }
  await walk(path.join(publicOutDir, "explore"));
  return removed;
}

export async function countFiles(dir: string): Promise<number> {
  let files = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) files += await countFiles(path.join(dir, entry.name));
    else files++;
  }
  return files;
}

export function publishAssetsPlugin(): Plugin & { nitro: NitroModule } {
  return {
    name: "lokali-publish-assets",
    apply: "build",
    enforce: "pre",
    nitro: {
      name: "lokali-publish-assets",
      setup(nitro) {
        if (nitro.options.dev) return;
        // Nitro has copied public/ by the time the server is compiled.
        nitro.hooks.hook("compiled", async () => {
          const removed = await pruneExploreTwins(nitro.options.output.publicDir);
          const files = await countFiles(nitro.options.output.dir);
          console.info(`[lokali-publish-assets] Removed ${removed.length} identical Explore twins from the output; it now holds ${files} files (publish limit: 50,000).`);
          if (files > MAX_PUBLIC_FILES) {
            throw new Error(`Final output contains ${files} files, exceeding the ${MAX_PUBLIC_FILES}-file publish budget. No unique pages were removed.`);
          }
        });
      },
    },
    config() {
      // Nitro owns public copying; a second copy by Vite only costs build time.
      return {
        build: { copyPublicDir: false },
        environments: { client: { build: { copyPublicDir: false } } },
      };
    },
  };
}

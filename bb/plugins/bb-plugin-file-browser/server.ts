// bb-plugin-file-browser — backend.
//
// Lists one directory level at a time on the bb server machine, so the
// frontend can lazily expand a tree. (bb.sdk.files.listPaths is recursive
// and depth-first, which can't show the direct children of a large folder.)
// Opening and editing files goes through bb's own file preview / editor.
import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const MAX_ENTRIES = 5000;
/** Larger files are left to bb's read-only preview. */
const MAX_EDIT_BYTES = 2 * 1024 * 1024;

const absolutePath = z
  .string()
  .min(1)
  .max(4096)
  .refine((path) => isAbsolute(path), "Path must be absolute");

const entrySchema = z.object({
  name: z.string(),
  path: z.string(),
  kind: z.enum(["directory", "file"]),
  symlink: z.boolean(),
});
export type DirEntry = z.infer<typeof entrySchema>;

export const rpcContract = defineRpcContract({
  info: {
    input: z.null(),
    output: z.object({
      homeDir: z.string(),
      hostId: z.string().nullable(),
    }),
  },
  list_dir: {
    input: z.object({ path: absolutePath }),
    output: z.object({
      path: z.string(),
      entries: z.array(entrySchema),
      truncated: z.boolean(),
    }),
  },
  monaco_assets: {
    input: z.null(),
    output: z.object({ baseUrl: z.string() }).nullable(),
  },
  read_file: {
    input: z.object({ path: absolutePath }),
    output: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("text"), content: z.string(), sha256: z.string() }),
      z.object({ kind: z.literal("unsupported"), reason: z.string() }),
    ]),
  },
  write_file: {
    input: z.object({
      path: absolutePath,
      content: z.string().max(MAX_EDIT_BYTES * 2),
      // null = file must not exist yet; a hash = file must still match it.
      expectedSha256: z.string().nullable(),
      force: z.boolean().optional(),
    }),
    output: z.discriminatedUnion("outcome", [
      z.object({ outcome: z.literal("written"), sha256: z.string() }),
      z.object({ outcome: z.literal("conflict"), currentSha256: z.string().nullable() }),
    ]),
  },
});

/**
 * Where the Monaco build lives: the copy bundled with bb's built-in File
 * Editor (follows bb upgrades), else an optional `vendor/monaco` copy here.
 */
function findMonacoDir(): string | null {
  const candidates: string[] = [];
  const entry = process.argv[1];
  if (entry !== undefined) {
    candidates.push(join(dirname(entry), "builtin-plugins", "monaco-editor", "dist", "monaco"));
  }
  const here = dirname(fileURLToPath(import.meta.url));
  candidates.push(join(here, "vendor", "monaco"), join(here, "..", "vendor", "monaco"));
  return candidates.find((dir) => existsSync(join(dir, "editor.js"))) ?? null;
}

const PREVIEW_TTL_MS = 60 * 60 * 1000;
const PREVIEW_RENEW_MS = 5 * 60 * 1000;

export default async function plugin(bb: BbPluginApi) {
  let preview: { baseUrl: string; expiresAtMs: number } | null = null;

  bb.rpc.register(rpcContract, {
    monaco_assets: async () => {
      if (preview === null || preview.expiresAtMs - Date.now() < PREVIEW_RENEW_MS) {
        const dir = findMonacoDir();
        if (dir === null) {
          bb.log.warn("Monaco bundle not found; the editor will use plain text mode");
          return null;
        }
        const created = await bb.sdk.files.createPreview({ rootPath: dir, ttlMs: PREVIEW_TTL_MS });
        preview = { baseUrl: created.baseUrl, expiresAtMs: created.expiresAtMs };
      }
      return { baseUrl: preview.baseUrl };
    },
    info: async () => {
      const config = await bb.sdk.system.config();
      return { homeDir: homedir(), hostId: config.primaryHostId };
    },
    list_dir: async ({ path }) => {
      const dir = normalize(path);
      const dirents = await readdir(dir, { withFileTypes: true });
      const truncated = dirents.length > MAX_ENTRIES;
      const entries = await Promise.all(
        dirents.slice(0, MAX_ENTRIES).map(async (dirent): Promise<DirEntry | null> => {
          const full = join(dir, dirent.name);
          if (dirent.isDirectory()) {
            return { name: dirent.name, path: full, kind: "directory", symlink: false };
          }
          if (dirent.isFile()) {
            return { name: dirent.name, path: full, kind: "file", symlink: false };
          }
          if (dirent.isSymbolicLink()) {
            // Follow the link to decide how to show it; skip broken links.
            const target = await stat(full).catch(() => null);
            if (target === null) return null;
            if (target.isDirectory() || target.isFile()) {
              return {
                name: dirent.name,
                path: full,
                kind: target.isDirectory() ? "directory" : "file",
                symlink: true,
              };
            }
          }
          return null; // sockets, fifos, devices
        }),
      );
      const list = entries.filter((entry): entry is DirEntry => entry !== null);
      list.sort((a, b) =>
        a.kind === b.kind
          ? a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" })
          : a.kind === "directory"
            ? -1
            : 1,
      );
      return { path: dir, entries: list, truncated };
    },
    read_file: async ({ path }) => {
      const file = await bb.sdk.files.read({ path: normalize(path) });
      if (file.contentEncoding !== "utf8") {
        return { kind: "unsupported" as const, reason: "This is a binary file, so it can't be edited here." };
      }
      if (file.sizeBytes > MAX_EDIT_BYTES) {
        return { kind: "unsupported" as const, reason: "This file is over 2 MB, too big to edit here." };
      }
      return { kind: "text" as const, content: file.content, sha256: file.sha256 };
    },
    write_file: async ({ path, content, expectedSha256, force }) => {
      const result = await bb.sdk.files.write({
        path: normalize(path),
        content,
        // Compare-and-swap so a save never silently clobbers a newer version
        // (for example one an agent just wrote). `force` overwrites anyway.
        ...(force === true ? {} : { expectedSha256 }),
      });
      if (result.outcome === "conflict") {
        return { outcome: "conflict" as const, currentSha256: result.currentSha256 };
      }
      return { outcome: "written" as const, sha256: result.sha256 };
    },
  });
}

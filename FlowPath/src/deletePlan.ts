export interface NoteToDelete { path: string; nodeTitle: string }

export interface DeletePlanInput {
  /** Resolved vault paths of notes linked by the nodes being deleted (may contain duplicates). */
  notes: NoteToDelete[];
  /** Note paths that must not be deleted, with a human reason. */
  keep: Map<string, string>;
  /** Every file path in the vault. Folders are implied by these paths. */
  allFiles: string[];
}

export interface DeletePlan {
  /** Topmost folders to trash, with every vault file inside (sorted). */
  folders: { path: string; files: string[] }[];
  /** Note files to trash on their own (not inside a planned folder). */
  files: string[];
  /** Notes that stay, with why. */
  kept: { path: string; reason: string }[];
  /** Every path that ends up in the trash (folders + loose files). */
  doomedPaths: string[];
}

const CONTENT_EXT = new Set(["md", "canvas", "base", "flowpath"]);

export function isContentFile(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  if (dot < 0) return false;
  return CONTENT_EXT.has(name.slice(dot + 1).toLowerCase());
}

const byPath = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function betterNoteFolder(path: string): string | null {
  const slash = path.lastIndexOf("/");
  if (slash < 0) return null;
  const folder = path.slice(0, slash);
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const base = dot < 0 ? name : name.slice(0, dot);
  const folderName = folder.slice(folder.lastIndexOf("/") + 1);
  return base !== "" && base === folderName ? folder : null;
}

export function planNoteDeletion(input: DeletePlanInput): DeletePlan {
  const doomed = new Set<string>();
  const keptMap = new Map<string, string>();
  for (const n of input.notes) {
    const reason = input.keep.get(n.path);
    if (reason !== undefined) keptMap.set(n.path, reason);
    else doomed.add(n.path);
  }

  const candidates = new Set<string>();
  for (const p of doomed) {
    const f = betterNoteFolder(p);
    if (f) candidates.add(f);
  }

  const removable: string[] = [];
  for (const folder of candidates) {
    const prefix = folder + "/";
    const ok = input.allFiles.every(
      (f) => !f.startsWith(prefix) || (!input.keep.has(f) && (doomed.has(f) || !isContentFile(f))),
    );
    if (ok) removable.push(folder);
  }

  const topmost = removable
    .filter((f) => !removable.some((o) => o !== f && f.startsWith(o + "/")))
    .sort(byPath);

  const folders = topmost.map((path) => ({
    path,
    files: input.allFiles.filter((f) => f.startsWith(path + "/")).sort(byPath),
  }));

  const files = [...doomed]
    .filter((p) => !topmost.some((f) => p.startsWith(f + "/")))
    .sort(byPath);

  const kept = [...keptMap.entries()]
    .map(([path, reason]) => ({ path, reason }))
    .sort((a, b) => byPath(a.path, b.path));

  return {
    folders,
    files,
    kept,
    doomedPaths: [...topmost, ...files].sort(byPath),
  };
}

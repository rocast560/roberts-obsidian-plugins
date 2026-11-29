// Pin state and the remembered words per link target. No Obsidian imports.

export interface Pin {
  path: string;
  subpath: string;
  words: string;
  label: string;
}

// path -> subpath -> words
export interface LinkPinData {
  pin: Pin | null;
  words: Record<string, Record<string, string>>;
}

export class PinStore {
  private data: LinkPinData;

  constructor(data: Partial<LinkPinData> | null, private save: (d: LinkPinData) => Promise<void>) {
    this.data = { pin: data?.pin ?? null, words: data?.words ?? {} };
  }

  get pin(): Pin | null {
    return this.data.pin;
  }

  async setPin(pin: Pin): Promise<void> {
    this.data.pin = pin;
    if (pin.words) {
      (this.data.words[pin.path] ??= {})[pin.subpath] = pin.words;
    }
    await this.save(this.data);
  }

  async clearPin(): Promise<void> {
    this.data.pin = null;
    await this.save(this.data);
  }

  wordsFor(path: string, subpath: string): string | undefined {
    const map = this.data.words[path];
    if (!map) return undefined;
    if (subpath in map) return map[subpath];
    const lower = subpath.toLowerCase();
    for (const key of Object.keys(map)) {
      if (key.toLowerCase() === lower) return map[key];
    }
    return undefined;
  }

  // Handles a file rename and a folder rename (anything under oldPath + "/").
  async renamePath(oldPath: string, newPath: string): Promise<void> {
    const move = (p: string): string | null => {
      if (p === oldPath) return newPath;
      if (p.startsWith(oldPath + "/")) return newPath + p.slice(oldPath.length);
      return null;
    };
    const next: LinkPinData["words"] = {};
    for (const [p, map] of Object.entries(this.data.words)) {
      next[move(p) ?? p] = map;
    }
    this.data.words = next;
    if (this.data.pin) {
      const np = move(this.data.pin.path);
      if (np !== null) this.data.pin = { ...this.data.pin, path: np };
    }
    await this.save(this.data);
  }
}

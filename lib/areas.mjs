// Map a repository's changed paths to C3 areas with its e2e/areas.toml (design section 7.2).
//
//   [areas.<name>]  paths = [globs]   (major = true marks the area major)
//   [major]         paths = [globs]   (a major change that names no area of its own)
//   [ignore]        paths = [globs]   (selects nothing)
// A changed path that matches no area and is not ignored is "unmapped": it selects that repository's own driver
// suite (the Server, which has none, selects the Agent's), and the run's change text says so, so the map gets fixed.
// A repository with no map is all unmapped. [major] decides only whether a change is major, never selection.
// Documentation-only changes select nothing.

/** The subset of TOML the area maps use: [tables], key = "string" | true/false | [strings] (multi-line allowed). */
export function parseMap(text) {
  const map = { areas: {}, major: [], ignore: [] };
  let table = null, pending = null;
  const strings = s => [...s.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(m => m[1]);
  for (const raw of text.split('\n')) {
    const line = raw.replace(/(^|\s)#.*$/, '').trim();
    if (pending) {
      pending.buf += ` ${line}`;
      if (line.includes(']')) { pending.done(strings(pending.buf)); pending = null; }
      continue;
    }
    if (!line) continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      const name = header[1].trim();
      if (name.startsWith('areas.')) { const area = name.slice(6); table = map.areas[area] = { paths: [], major: false }; }
      else if (name === 'major') table = { set paths(v) { map.major = v; } };
      else if (name === 'ignore') table = { set paths(v) { map.ignore = v; } };
      else table = null;
      continue;
    }
    const kv = /^([A-Za-z_]+)\s*=\s*(.*)$/.exec(line);
    if (!kv || !table) continue;
    const [, key, value] = kv;
    if (key === 'paths') {
      const t = table;
      if (value.includes(']')) t.paths = strings(value);
      else pending = { buf: value, done: v => { t.paths = v; } };
    } else if (key === 'major') table.major = value === 'true';
  }
  return map;
}

/** A glob as areas.toml writes them: ** any depth, * within one path segment. */
export function globRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') { re += glob[i + 2] === '/' ? '(?:.*/)?' : '.*'; i += glob[i + 2] === '/' ? 2 : 1; }
    else if (c === '*') re += '[^/]*';
    else re += c.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/** The areas a change selects: { areas, unmapped, major }. `map` is null when the repository has no areas.toml. */
export function select(map, paths) {
  const hit = (globs, path) => globs.some(g => globRegExp(g).test(path));
  const areas = new Set(), unmapped = [];
  let major = false;
  for (const path of paths) {
    if (!map) { unmapped.push(path); continue; }
    // [major] and major = true decide only whether the change is major, ignored paths included (C3).
    if (hit(map.major, path)) major = true;
    if (hit(map.ignore, path)) continue;
    let matched = false;
    for (const [area, def] of Object.entries(map.areas)) {
      if (hit(def.paths, path)) { areas.add(area); matched = true; major ||= def.major; }
    }
    if (!matched) unmapped.push(path);
  }
  return { areas: [...areas].sort(), unmapped, major };
}

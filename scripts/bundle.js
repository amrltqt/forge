const groups = ["models", "actions", "bindings", "events", "services", "migrations"];
const source = (g) => g === "actions" || g === "migrations";
const json = (value) => JSON.stringify(value, null, 2) + "\n";
function valid(name) {
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(name)) throw Error("Invalid component filename");
}

// Refuse to overwrite local edits or leave stale files in an existing tree.
export async function writeBundle(dir, config) {
  await Deno.mkdir(dir);
  await Deno.writeTextFile(dir + "/manifest.json", json({ version: config.version }));
  for (const group of groups) {
    const path = dir + "/" + group;
    await Deno.mkdir(path);
    for (const definition of config[group]) {
      valid(definition.name);
      const file = path + "/" + definition.name;
      const { code, ...meta } = definition;
      await Deno.writeTextFile(file + ".json", json(meta), { createNew: true });
      if (source(group)) await Deno.writeTextFile(file + ".ts", code, { createNew: true });
    }
  }
}

export async function readBundle(dir) {
  const manifest = dir + "/manifest.json";
  if (!(await Deno.lstat(manifest)).isFile) throw Error("Expected manifest.json");
  const config = JSON.parse(await Deno.readTextFile(manifest));
  if (config.version !== 1 || Object.keys(config).length !== 1) {
    throw Error("Expected version 1 manifest");
  }
  for (const group of groups) {
    const path = dir + "/" + group;
    config[group] = [];
    const files = new Set();
    try {
      if (!(await Deno.lstat(path)).isDirectory) throw Error("Expected directory " + path);
      for await (const entry of Deno.readDir(path)) {
        if (!entry.isFile) throw Error("Unexpected entry " + entry.name);
        files.add(entry.name);
      }
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) continue;
      throw error;
    }
    for (const file of [...files].sort()) {
      if (!file.endsWith(".json")) continue;
      const name = file.slice(0, -5);
      valid(name);
      const meta = JSON.parse(await Deno.readTextFile(path + "/" + file));
      if (meta.name !== name || "code" in meta) throw Error("Invalid metadata " + file);
      files.delete(file);
      if (source(group)) {
        if (!files.delete(name + ".ts")) throw Error("Missing source for " + name);
        meta.code = await Deno.readTextFile(path + "/" + name + ".ts");
      }
      config[group].push(meta);
    }
    if (files.size) throw Error("Unexpected files in " + path + ": " + [...files].join(", "));
  }
  return config;
}

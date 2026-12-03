// The flow fixtures use flat YAML mappings, scalar values and Obsidian link lists.
function scalar(input) {
  if (!input.trim()) return "";
  if (input.startsWith("[") && input.endsWith("]")) {
    try { return JSON.parse(input); } catch { return input.slice(1, -1).split(",").map(v => v.trim()); }
  }
  if (input.startsWith('"')) return JSON.parse(input);
  return input;
}

function parseYaml(text) {
  const fields = {};
  let active;
  for (const line of text.split(/\r?\n/)) {
    const entry = /^([\w_]+):\s*(.*)$/.exec(line);
    if (entry) {
      active = entry[1];
      fields[active] = scalar(entry[2]);
      continue;
    }
    const item = /^\s+- (.+)$/.exec(line);
    if (item && active) {
      if (!Array.isArray(fields[active])) fields[active] = [];
      fields[active].push(scalar(item[1]));
    }
  }
  return fields;
}

function stringifyYaml(fields) {
  return Object.entries(fields).map(([k, v]) => k + ": " + JSON.stringify(v)).join("\n") + "\n";
}

module.exports = { parseYaml, stringifyYaml };

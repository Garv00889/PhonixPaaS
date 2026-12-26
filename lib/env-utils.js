function parseEnvText(rawText) {
  const result = {};
  if (!rawText || typeof rawText !== 'string') return result;

  const lines = rawText.replace(/\r\n/g, '\n').split('\n');
  for (let line of lines) {
    line = line.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) {
      line = line.slice(7).trim();
    }
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;

    const key = line.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      const quote = val[0];
      val = val.slice(1, -1);
      if (quote === '"') {
        val = val.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\"/g, '"');
      }
    } else {
      // Strip inline comment only if preceded by whitespace
      const hashIdx = val.search(/\s+#/);
      if (hashIdx !== -1) {
        val = val.slice(0, hashIdx).trim();
      }
    }
    result[key] = val;
  }
  return result;
}

function serializeEnvMap(envObj = {}) {
  return Object.entries(envObj)
    .filter(([key]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(String(key || '').trim()))
    .map(([key, val]) => {
      const str = val == null ? '' : String(val);
      if (/[\s#"'\\]/.test(str) || str.includes('\n')) {
        const escaped = str
          .replace(/\\/g, '\\\\')
          .replace(/\n/g, '\\n')
          .replace(/\r/g, '\\r')
          .replace(/"/g, '\\"');
        return `${key}="${escaped}"`;
      }
      return `${key}=${str}`;
    })
    .join('\n');
}

module.exports = {
  parseEnvText,
  serializeEnvMap
};

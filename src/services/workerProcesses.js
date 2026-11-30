// Only PIDs and classifications leave this module. Command lines can contain credentials.
import { execFileSync } from 'node:child_process';
export function classifyWorkers(rows) {
  const nodes = rows.filter((p) => /^node(?:\.exe)?$/i.test(p.Name));
  const npm = nodes.filter((p) => /(?:^|[\\/\s"])npm-cli\.js(?:"|\s|$)/i.test(p.CommandLine));
  const workers = nodes.filter(
    (p) =>
      !npm.includes(p) &&
      /(?:^|[\\/\s"])(?:src[\\/]index|scripts[\\/]start)\.js(?:"|\s|$)/i.test(p.CommandLine),
  );
  return { npm: npm.map((p) => +p.ProcessId), workers: workers.map((p) => +p.ProcessId) };
}
export function windowsWorkers() {
  const data = execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `@(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Select-Object ProcessId,Name,CommandLine) | ConvertTo-Json -Compress`,
    ],
    { timeout: 5000, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  return classifyWorkers([JSON.parse(data.trim() || '[]')].flat());
}

/**
 * Builds a clean, self-contained, shareable bundle of the CE Daily Monitor Inspector
 * under dist/ce-monitor-inspector/ and dist/ce-monitor-inspector.zip.
 *
 * Zero npm dependencies required — anyone with Node.js 18+ can double-click
 * Launch_Monitor_Inspector.bat (Windows) or run ./launch_monitor.sh (macOS/Linux).
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const outDir = path.join(distDir, 'monitor-inspector');
const zipPath = path.join(distDir, 'monitor-inspector.zip');

const FILES_TO_COPY = [
  'daily_monitor_inspector.js',
  'daily_monitor_dashboard.html',
  'alert_routing.html',
  'rca_report.html',
  'login.html',
  'admin_tokens.html',
  'Launch_Monitor_Inspector.bat',
  'launch_monitor.sh',
  path.join('lib', 'alert-routing.js'),
  path.join('lib', 'auth.js')
];

// Clean previous build
if (fs.existsSync(outDir)) fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(path.join(outDir, 'lib'), { recursive: true });

for (const rel of FILES_TO_COPY) {
  const src = path.join(rootDir, rel);
  const dst = path.join(outDir, rel);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing required file: ${rel}`);
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

// Write a clean, minimal package.json (zero external dependencies needed)
const minimalPkg = {
  name: 'monitor-inspector',
  version: '1.0.0',
  description: 'Shareable Monitor Inspector with Token Authentication & Admin Token Management',
  main: 'daily_monitor_inspector.js',
  scripts: {
    start: 'node daily_monitor_inspector.js --serve --open',
    'launch:monitors': 'node daily_monitor_inspector.js --serve --open',
    serve: 'node daily_monitor_inspector.js --serve',
    check: 'node daily_monitor_inspector.js'
  },
  engines: {
    node: '>=18.0.0'
  }
};
fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify(minimalPkg, null, 2) + '\n', 'utf8');

// Write a clean .env.example with NO personal secrets
const cleanEnvExample = [
  '# Monitor Inspector Configuration',
  '# Copy this file to `.env` and fill in your Datadog token.',
  '',
  '# Datadog site (default: datadoghq.eu)',
  'DATADOG_SITE=datadoghq.eu',
  '',
  '# Datadog Personal Access Token (Bearer token)',
  'DATADOG_ACCESS_TOKEN=',
  '',
  '# Optional: Custom port (default: 8888)',
  '# PORT=8888',
  '',
  '# Optional: Set your own fixed Admin token & display name.',
  '# If omitted, a secure Admin token is auto-generated on first run',
  '# and saved to ADMIN_TOKEN_KEEP_PRIVATE.txt.',
  '# ADMIN_NAME=Admin (Owner)',
  '# ADMIN_TOKEN=',
  ''
].join('\n');
fs.writeFileSync(path.join(outDir, '.env.example'), cleanEnvExample, 'utf8');

// Write a clear README for sharing with the team / company
const readme = `# Monitor Inspector (Shareable Edition)

Self-contained Datadog Monitor Inspector, Historical Time-Travel RCA, and Alert Routing interface with **Token-Based Authentication** and **Admin Team Token Management**.

- **Zero dependencies** (requires only Node.js 18+ — no \`npm install\` needed)
- **One-click launch** on \`http://localhost:8888\`
- **Admin + Team Member access control** with expirable & revocable tokens

## Quick Start (3 Steps)

1. **Configure Datadog credentials**
   Copy \`.env.example\` to \`.env\` and set your \`DATADOG_ACCESS_TOKEN\` (and \`DATADOG_SITE=datadoghq.eu\`).
2. **Launch the interface**
   - **Windows:** Double-click \`Launch_Monitor_Inspector.bat\`
   - **macOS / Linux:** Run \`chmod +x launch_monitor.sh && ./launch_monitor.sh\`
   - **Terminal:** Run \`npm start\`
   Your browser will automatically open \`http://localhost:8888\`.
3. **Sign in as Admin**
   - On the very first launch, a master Admin token is automatically generated and saved to \`ADMIN_TOKEN_KEEP_PRIVATE.txt\` (and printed in the terminal).
   - Sign in on the login screen using that token.
   - Click **🔑 Team Tokens** in the top bar (or go to \`http://localhost:8888/admin\`) to generate individual access tokens for teammates, set expiration dates, copy ready-to-send invites, or revoke access anytime.

## Security Notes
- Tokens are stored only as SHA-256 hashes in \`auth_tokens.json\` (never in plaintext).
- Sessions use HMAC-SHA256 signed \`HttpOnly\` cookies and are verified against active tokens on every request.
- Revoking a teammate's token immediately invalidates their active session.
- Keep \`.env\`, \`auth_tokens.json\`, and \`ADMIN_TOKEN_KEEP_PRIVATE.txt\` private.
`;
fs.writeFileSync(path.join(outDir, 'README.md'), readme, 'utf8');

// Create zip archive on Windows (or zip CLI on Unix)
if (fs.existsSync(zipPath)) fs.rmSync(zipPath, { force: true });
try {
  if (process.platform === 'win32') {
    execSync(
      `powershell -NoProfile -Command "Compress-Archive -Path '${outDir}\\*' -DestinationPath '${zipPath}' -Force"`,
      { stdio: 'inherit' }
    );
  } else {
    execSync(`cd "${outDir}" && zip -r "${zipPath}" .`, { stdio: 'inherit' });
  }
  console.log(`\nShareable bundle ready:`);
  console.log(`  Folder: ${outDir}`);
  console.log(`  Zip   : ${zipPath}\n`);
} catch (err) {
  console.log(`\nShareable folder ready at: ${outDir}`);
  console.log(`(Could not create zip automatically: ${err.message})\n`);
}

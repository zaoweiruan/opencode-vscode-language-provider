const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { build } = require("esbuild");
const { runTests } = require("@vscode/test-electron");

const root = path.resolve(__dirname, "../..");

function findVSCodeExecutable() {
  const fromEnv = process.env.VSCODE_EXECUTABLE;
  if (fromEnv && fs.existsSync(fromEnv)) {
    return fromEnv;
  }

  const candidates = [];
  if (process.platform === "win32") {
    try {
      const output = execFileSync("where.exe", ["code"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      for (const line of output.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }
        const directory = path.dirname(trimmed);
        candidates.push(path.resolve(directory, "..", "Code.exe"));
        candidates.push(path.resolve(directory, "..", "..", "Code.exe"));
      }
    } catch {
      // Fall through to well-known install locations.
    }
  }

  if (process.env.LOCALAPPDATA) {
    candidates.push(
      path.join(process.env.LOCALAPPDATA, "Programs", "Microsoft VS Code", "Code.exe"),
    );
    candidates.push(
      path.join(process.env.LOCALAPPDATA, "Programs", "Microsoft VS Code Insiders", "Code - Insiders.exe"),
    );
  }
  if (process.env.ProgramFiles) {
    candidates.push(path.join(process.env.ProgramFiles, "Microsoft VS Code", "Code.exe"));
  }

  return candidates.find(
    (candidate) =>
      typeof candidate === "string" &&
      candidate.toLowerCase().endsWith(".exe") &&
      fs.existsSync(candidate),
  );
}

async function main() {
  execFileSync(process.execPath, [path.join(root, "esbuild.mjs")], {
    stdio: "inherit",
    cwd: root,
  });

  await build({
    entryPoints: [path.join(root, "test/extension/extension.test.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    outfile: path.join(root, "test/extension/out/extension.test.js"),
    external: ["vscode", "mocha"],
    mainFields: ["module", "main"],
    sourcemap: true,
    logLevel: "warning",
  });

  const vscodeExecutablePath = findVSCodeExecutable();
  if (!vscodeExecutablePath) {
    throw new Error("VS Code executable not found. Set VSCODE_EXECUTABLE to the Code.exe path.");
  }

  const exitCode = await runTests({
    vscodeExecutablePath,
    extensionDevelopmentPath: root,
    extensionTestsPath: path.resolve(__dirname, "index.js"),
    launchArgs: ["--disable-gpu", "--skip-welcome", "--skip-release-notes"],
    extensionTestsEnv: {
      OPENCODE_TEST_EXTENSION_ROOT: root,
      OPENCODE_EXTENSION_TEST_KEY: "extension-test-secret",
    },
  });

  if (typeof exitCode === "number" && exitCode !== 0) {
    process.exit(exitCode);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

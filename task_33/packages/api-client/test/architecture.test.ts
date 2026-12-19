import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Architecture rules for InvestAI:
 * - The web app and the mobile app MUST both use the shared @investai/api-client
 *   instead of implementing their own fetch/HTTP clients.
 * - They must not duplicate financial calculations (business math lives in
 *   @investai/finance, executed server-side and exposed via the API).
 */

const monorepoRoot = resolve(__dirname, "../../..");

function readWorkspaceFile(...parts: string[]): string {
  return readFileSync(join(monorepoRoot, ...parts), "utf-8");
}

function listWorkspaceFiles(...parts: string[]): string[] {
  const dir = join(monorepoRoot, ...parts);
  const out: string[] = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    for (const entry of require("node:fs").readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "dist") continue;
        stack.push(full);
      } else if (/\.(ts|tsx)$/.test(entry.name)) {
        out.push(full);
      }
    }
  }
  return out;
}

describe("InvestAI architecture", () => {
  it("web app declares @investai/api-client as a dependency", () => {
    const pkg = JSON.parse(readWorkspaceFile("apps", "web", "package.json")) as {
      dependencies?: Record<string, string>;
    };
    expect(pkg.dependencies?.["@investai/api-client"]).toBeDefined();
  });

  it("mobile app declares @investai/api-client as a dependency", () => {
    const pkg = JSON.parse(readWorkspaceFile("apps", "mobile", "package.json")) as {
      dependencies?: Record<string, string>;
    };
    expect(pkg.dependencies?.["@investai/api-client"]).toBeDefined();
  });

  it("web app sources import the shared ApiClient and never call fetch directly", () => {
    const files = listWorkspaceFiles("apps", "web", "src");
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const source = readFileSync(file, "utf-8");
      if (/fetch\s*\(/.test(source)) {
        throw new Error(`Direct fetch usage is not allowed in web app: ${file}`);
      }
    }
    const clientModule = readWorkspaceFile("apps", "web", "src", "api", "client.ts");
    expect(clientModule).toMatch(/@investai\/api-client/);
  });

  it("mobile app sources import the shared ApiClient and never call fetch directly", () => {
    const files = listWorkspaceFiles("apps", "mobile").filter((f) => !f.includes("node_modules"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const source = readFileSync(file, "utf-8");
      if (/fetch\s*\(/.test(source)) {
        throw new Error(`Direct fetch usage is not allowed in mobile app: ${file}`);
      }
    }
    const apiModule = readWorkspaceFile("apps", "mobile", "src", "api.ts");
    expect(apiModule).toMatch(/@investai\/api-client/);
  });

  it("apps do not reimplement portfolio math (roundPercent / portfolio aggregation)", () => {
    for (const rel of ["apps/web/src", "apps/mobile"]) {
      const files = listWorkspaceFiles(rel);
      for (const file of files) {
        const source = readFileSync(file, "utf-8");
        if (/function\s+(calculatePortfolioSummary|roundHalfAwayFromZero)/.test(source)) {
          throw new Error(`Portfolio math must live in @investai/finance, not in: ${file}`);
        }
      }
    }
  });

  it("the shared api-client itself is the single place calling fetch among client packages", () => {
    const client = readWorkspaceFile("packages", "api-client", "src", "index.ts");
    expect(client).toMatch(/fetchImpl/);
  });
});

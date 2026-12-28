import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(import.meta.dirname, '..');

interface PackageManifest {
  name?: unknown;
  private?: unknown;
  type?: unknown;
  packageManager?: unknown;
}

interface TsConfigBase {
  compilerOptions?: Record<string, unknown>;
}

async function readJson<T>(relativePath: string): Promise<T> {
  const raw = await readFile(resolve(repoRoot, relativePath), 'utf8');
  return JSON.parse(raw) as T;
}

describe('monorepo baseline configuration', () => {
  it('declares apps/* and packages/* in pnpm-workspace.yaml', async () => {
    const workspaceYaml = await readFile(resolve(repoRoot, 'pnpm-workspace.yaml'), 'utf8');
    expect(workspaceYaml).toContain('apps/*');
    expect(workspaceYaml).toContain('packages/*');
  });

  it('pins pnpm and keeps root package private ESM', async () => {
    const rootPkg = await readJson<PackageManifest>('package.json');
    expect(rootPkg.name).toBe('canaryforge');
    expect(rootPkg.private).toBe(true);
    expect(rootPkg.type).toBe('module');
    expect(typeof rootPkg.packageManager).toBe('string');
    expect(String(rootPkg.packageManager).startsWith('pnpm@')).toBe(true);
  });

  it('enforces required strict TypeScript flags in tsconfig.base.json', async () => {
    const tsConfig = await readJson<TsConfigBase>('tsconfig.base.json');
    const options = tsConfig.compilerOptions;
    expect(options).toBeDefined();

    const requiredTrueFlags = [
      'strict',
      'noUncheckedIndexedAccess',
      'exactOptionalPropertyTypes',
      'noImplicitOverride',
      'noImplicitReturns',
      'noFallthroughCasesInSwitch',
      'noUnusedLocals',
      'noUnusedParameters',
      'noPropertyAccessFromIndexSignature',
      'useUnknownInCatchVariables',
      'forceConsistentCasingInFileNames',
      'isolatedModules',
      'verbatimModuleSyntax',
    ] as const;

    for (const flag of requiredTrueFlags) {
      expect(options?.[flag], `Expected compilerOptions.${flag} to be true`).toBe(true);
    }
  });

  it('defines all five private ESM workspace packages', async () => {
    const expectedWorkspaces = [
      { path: 'packages/shared/package.json', name: '@canaryforge/shared' },
      { path: 'apps/api/package.json', name: '@canaryforge/api' },
      { path: 'apps/proxy/package.json', name: '@canaryforge/proxy' },
      { path: 'apps/web/package.json', name: '@canaryforge/web' },
      { path: 'apps/demo-service/package.json', name: '@canaryforge/demo-service' },
    ] as const;

    for (const ws of expectedWorkspaces) {
      const pkg = await readJson<PackageManifest>(ws.path);
      expect(pkg.name, ws.path).toBe(ws.name);
      expect(pkg.private, ws.path).toBe(true);
      expect(pkg.type, ws.path).toBe('module');
    }
  });
});
